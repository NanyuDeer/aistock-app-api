# 044 经济日历 2027 导入报告

> 状态：✅ 已完成（2026-12-16，证据：本地库 822 条 / TE-1~TE-3 校验通过 / TE-4~TE-5 单测 24 passed；**服务器侧 044 迁移待负责人执行，见第九节**）

> **本任务做完，Q3 仍然是 `insufficient`。** 日历只能解决「哪一天有这事 / 提前告知 / 排期参考」，
> 解决不了「哪一分钟 / 官方首发时间 / 当时市场知道什么」——不能拿日历证明「市场在 12 月 10 日就知道 18 日要议息」。
>
> 任务 2 · 经济日历接入（2026-12-16）
> 表：`public.economic_calendar`
> 来源：J.P.Morgan Economic Calendar 2027（PDF，日粒度）
> 迁移文件：`src/db/migrations/044_economic_calendar.sql` + `044_economic_calendar_2027_data.sql`

## 一、结果摘要

| 指标 | 值 |
|---|---|
| 入库条数 | **822**（TE-1 要求 ≥200 ✅） |
| 日期范围 | 2027-01-01 ~ 2027-12-30 |
| `time_precision` 分布 | `day` 822 / `exact` 0，**无 NULL**（TE-2 ✅） |
| `event_key` 非空率 | 822/822 = **100%**（TE-3 要求 ≥95% ✅） |
| `event_key` 种类 | 67 |
| `event_time` 非空条数 | 0（本批统一按日粒度） |
| `(event_key, event_date)` 重复 | 0（唯一索引 `uq_econ_cal_event_key_date` 保障） |

## 二、按月分布

| 月 | 条数 |
|---|---|
| 01 | 67 |
| 02 | 67 |
| 03 | 72 |
| 04 | 67 |
| 05 | 65 |
| 06 | 74 |
| 07 | 67 |
| 08 | 66 |
| 09 | 71 |
| 10 | 67 |
| 11 | 71 |
| 12 | 68 |

## 三、按国家分布

| 国家 | 条数 |
|---|---|
| US | 822 |

（本批数据源为 J.P.Morgan 美国经济日历，故全部为 US。）

## 四、按重要度分布

| importance | 条数 |
|---|---|
| 5 | 52 |
| 4 | 92 |
| 3 | 518 |
| 2 | 148 |
| 1 | 12 |

### importance 分级口径（本条为项目内新定，任务书未规定）

项目里已有的 `importance` 有两套语义，都不适用于本表：`event_timeline` / `MarketCalendarEventService`
用 high/medium/low（按事件词元或来源分级）；`macro_expectations` 的 `SMALLINT` 是外部接口原值、
只做「≥3 入库」的粗筛。**经济日历的 1-5 级为本任务新定口径，按「对 A 股宏观定价的影响权重」排序：**

| 级别 | 含义 | 覆盖事件 |
|---|---|---|
| 5 | 最高：货币政策 / 通胀 / 就业的三大主指标 | FOMC 决议、CPI、非农就业（NFP）、PCE |
| 4 | 高：重要景气与消费指标 | PPI、GDP、ISM 制造业/服务业、零售销售、JOLTS、ADP、就业成本指数 ECI |
| 3 | 中：常规月度数据（默认值） | 各类 PMI 初值/终值、初请失业金、耐用品、工业产出、房价、信心指数等 |
| 2 | 低：只影响流动性、不直接反映经济基本面 | 国债拍卖（含续发）、TIPS/FRN 拍卖、ADP 周度 NER Pulse |
| 1 | 最低：休市安排 | 美国市场休市（元旦、马丁·路德·金日、独立日、感恩节、圣诞节等） |

下游用法（已按此口径实现）：
- `upcoming_this_week` / 晨报「本周关注」：`importance >= 4`（只要 4/5 级），最多 5 条；
- `attach_upcoming_events`：`importance >= 4`（窗口内匹配）；
- 前端 FE-3：`importance >= 5` → 红点 + 加粗（强调色），其余 → 橙点。

（若负责人另行给出分级标准，只需改 `044_economic_calendar_2027_data.sql` 的 `importance` 值，
下游的 `>= 4` 阈值与前端 `>= 5` 强调色均按新值自动生效。）

## 五、按 event_key 分布（前 15，其余见下）

| event_key | 条数 |
|---|---|
| US_JOBLESS_CLAIMS | 52 |
| US_ADP_NER | 40 |
| US_MICHIGAN | 24 |
| US_MFG_PMI | 23 |
| US_SERV_PMI | 23 |
| US_FOMC | 16 |
| US_ADP | 12 |
| US_ADVANCE_IND | 12 |
| US_AUTO_SALES | 12 |
| US_BUSINESS_INV | 12 |
| US_CASE_SHILLER | 12 |
| US_CONF_BOARD_CONF | 12 |
| US_CONSTRUCTION | 12 |
| US_CONSUMER_CREDIT | 12 |
| US_CPI | 12 |

完整 67 类明细可通过以下 SQL 复核：

```sql
SELECT event_key, count(*) FROM economic_calendar
GROUP BY 1 ORDER BY 2 DESC, 1;
```

## 六、已执行的校验

```sql
-- TE-1 总数
SELECT count(*) FROM economic_calendar;                         -- 822

-- TE-2 time_precision 无 NULL
SELECT count(*) FROM economic_calendar
WHERE time_precision IS NULL;                                    -- 0

-- TE-3 event_key 覆盖率
SELECT count(*) FROM economic_calendar
WHERE event_key IS NULL OR btrim(event_key) = '';                -- 0

-- 唯一性
SELECT count(*) FROM (SELECT event_key, event_date, count(*) c
  FROM economic_calendar GROUP BY 1,2 HAVING count(*) > 1) t;    -- 0

-- day 精度不得带时刻
SELECT count(*) FROM economic_calendar
WHERE time_precision = 'day' AND event_time IS NOT NULL;         -- 0
```

## 七、执行记录

- 2026-12-16 22:0x 执行 `044_economic_calendar.sql`：CREATE TABLE / 2 个索引 / 6 条 COMMENT 全部成功
- 2026-12-16 22:0x 执行 `044_economic_calendar_2027_data.sql`：822 条 INSERT + COMMIT 成功
- 备注：导入前该 PostgreSQL 服务处于 Stopped，已用 `pg_ctl` 以当前用户身份启动（数据目录 `D:\SQL\data`）；服务开机自启配置未改动。

## 八、注意事项（任务书红线）

1. 本表是**预告**，不是 PIT 台账：不能用来证明「当时市场知道什么」。
2. 不写回真实值：表里没有 actual/forecast/status 字段，数据公布后的真实值归任务 4。
3. 不污染 `event_calendar.py`：本表与新模块独立，`event_key` 命名空间不共用。

## 九、上线交接（服务器侧 · 开发无权限，由负责人执行）

> 本节写给部署负责人：开发侧只做到「代码 + 迁移 SQL 进仓库」，服务器库里的表需要在这边手动执行一次。

**为什么必须手动执行**：项目没有自动迁移机制——`deploy/deploy.sh` 只跑 `scripts/001_init_tables.sql`，不会按序执行 `src/db/migrations/`。本地开发库（`D:\SQL\data`）已建表并导入，但那只是本机，**服务器库上还没有 `economic_calendar` 表**。

**部署顺序（先建表 → 再重启）**：

```bash
cd /home/aistock/aistock-app-api

# 1) 建表（CREATE TABLE + 2 个索引 + COMMENT，幂等，重复执行无害）
psql "$DATABASE_URL" -f src/db/migrations/044_economic_calendar.sql

# 2) 导入 822 条 2027 数据（BEGIN/COMMIT 包着；重复执行会撞唯一索引，只跑一次）
psql "$DATABASE_URL" -f src/db/migrations/044_economic_calendar_2027_data.sql

# 3) 校验（期望值逐条对照）
psql "$DATABASE_URL" -c "SELECT count(*) FROM economic_calendar;"                                   # 822
psql "$DATABASE_URL" -c "SELECT count(*) FROM economic_calendar WHERE time_precision IS NULL;"        # 0
psql "$DATABASE_URL" -c "SELECT count(*) FROM economic_calendar WHERE event_key IS NULL OR btrim(event_key)='';"  # 0

# 4) 重启后端（在 run migration 之后，避免服务先起来查空表）
pm2 restart aistock-app-api
```

**若希望把这一步固化进发版流程**：可在 `deploy.sh` 第 3 步之后加一段「执行 `src/db/migrations/044_*.sql`」——但 `deploy/` 属于 AGENTS.md 的强制人审清单，需负责人审过再改；不建议直接把所有 migrations 通跑（历史迁移有改表/删数据的，混跑风险大）。

**本地 vs 服务器，哪些跟着走、哪些要补**：

| 我在本地做的 | 提交后服务器侧 |
|---|---|
| `044_*.sql` 两个迁移文件、`EconomicCalendarService`、接入代码、测试、文档 | ✅ 随分支进仓库自动生效（编译+重启后） |
| 本地 PG 里建表 + 导入 822 条 | ❌ 需负责人按上面命令补执行一次 |
| 临时改的 `env/.env.development.local`（指向本地 3000） | ✅ 该文件被 gitignore，不会提交；服务器/他人拉到的仍是线上地址 |

> 如 044 的迁移已在服务器库上跑过，重跑第 2 步会因唯一索引 `uq_econ_cal_event_key_date` 报错（属预期，见 `INSERT ... ON CONFLICT` 未加），可先 `SELECT count(*) FROM economic_calendar` 确认条数。
