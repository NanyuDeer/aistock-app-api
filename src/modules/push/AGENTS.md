# push 推送模块

## 功能
微信模板消息推送、飞书卡片推送、龙头股/机构调研推荐推送、市场事件重磅推送。

## 2026-11-30 修复：market_event 推送失败噪音 + 脏 openid 过滤

- **现象**：单日 2 条 `market_event`，每条 11 人成功 / **37 人失败**（40003 invalid openid 23 人、43004 require subscribe 14 人），且每个失败 openid 打一行日志（日志 148 行）→ 观感为「555 条失败」。
- **修复**：
  - 新增 `classifyWechatFailure()`（导出）：把 40003 归 `invalid_openid`、43004 归 `require_subscribe`、其余归 `other`；
  - `dispatchMarketEventPush` 不再逐 openid 打失败日志，循环结束只打一条 `dispatch done` 汇总（含 `reasons` 分类计数）；明细仍逐条落 `wechat_push_logs`；
  - `PushResult` 新增可选 `errcode_counts`（加性字段）；
  - `getAllWechatOpenids()` 排除**近 7 天**返回过 40003 的 openid（这类 openid 不属于本公众号，重试永远失败）；7 天窗口让重新授权/关注后自动恢复。实测当日排除 23 个脏 openid，剩余 35 个。
- **未修（产品侧）**：43004 是用户未关注公众号，模板消息无法送达，只能引导关注/改用订阅消息。
- 配置提醒：`WECHAT_TEMPLATE_MARKET_EVENT` 未配置时回退 `WECHAT_TEMPLATE_ID`，需确认模板归属。
- 测试：`__tests__/wechatPushFailure.spec.ts`（分类 3 例 + SQL 过滤断言 + 汇总日志/计数 2 例）。


## 对外接口（路由）
- `GET /api/potential-stocks/push-history` — 推送历史
- `GET /api/potential-stocks/push-ranking` — 推送排名
- `POST /api/internal/push-leader` — 手动触发龙头股推送
- `POST /api/internal/push-institution-research` — 手动触发机构调研推送
- `POST /api/internal/push-stock-info` — 手动触发自选股异动推送
- `POST /internal/push/market-event` — Python Agent 触发的市场事件重磅推送（需 X-Internal-Token）
- `ALL /api/auth/wechat/push` — 微信事件推送回调

## 核心文件
- `controller.ts` — PotentialStockPushController
- `wechatEventController.ts` — 微信事件处理
- `MessagePushService.ts` — 消息推送服务（飞书定时调度 + 市场事件飞书卡片）
- `WechatPushService.ts` — 微信模板消息推送（含市场事件推送 `dispatchMarketEventPush()`）

## 依赖的 shared 类型
- `shared/utils/response` — 统一响应
- `core/db` — 数据库连接

## 跨模块依赖
- `modules/monitor/WindLeaderService` — 龙头股数据
- `modules/monitor/HotBurstService` — 机构调研热门股
- `modules/crawler/StockInfoPushService` — 自选股异动推送
- `modules/auth/scanLoginController` — 微信 access_token

## 开发注意事项
- 推送调度器通过 `MessagePushService.startScheduler()` 启动
- 潜力股 `push_price` 固定为推荐日前一交易日收盘价；收益率仅由后端按结算后的 `latest_price` 计算。
- 推送历史接口只返回已完成收盘结算的记录，当日推荐在 15:30 后结算成功前不展示。
- 微信推送需要有效 access_token
- **微信 API 调用必须使用原生 `fetch`**，禁止用 `sessionFetch`（自定义 https.Agent keepAlive 会导致 HTTP 412）
