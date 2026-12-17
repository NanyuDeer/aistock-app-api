# 自选股洞察反证接口

> 状态：✅ 接口开发完成（2026-12-17，refutation.spec.ts 4 项通过），待联合发布审核。

POST /internal/stock-trace/refutations 要求 x-internal-token。关闭或鉴权失败返回 403，契约或归属不符返回 422。按 event_id、snapshot_id 和已通过校验的 result_id 验证原判断和证据。run_id 标识一次运行，重复提交可补齐失败记录，不能覆盖已有成功报告。原结果删除时关联记录级联删除。

详情按当前 artifact.resultId 取最近 20 条，按创建时间倒序。refutations 缺失表示不展示，null 表示读取异常，空数组表示暂无运行，单条 report 为 null 表示该次失败。测试命令为 node --import tsx --test src/modules/stock-trace/__tests__/refutation.spec.ts。

## 联合部署与验证

本次交付默认关闭。效果评估未通过，暂缓优化。真机验收已延期。合并代码不会自动开启功能。

1. 在隔离环境确认 PostgreSQL 已初始化 stock_trace_results，先执行 API 仓库的 sql 文件
   `psql -v ON_ERROR_STOP=1 -f src/db/migrations/044_stock_trace_refutations.sql`，连接由环境提供。检查 `SELECT to_regclass('stock_trace_refutations');` 返回表名。
2. 两端先以 `STOCK_REFUTATION_ENABLED=false` 部署。确认 API 的 INTERNAL_API_TOKEN 与 Agent 内部请求令牌相符，禁止使用默认值。检查 Agent 的 Node 地址、Redis 消费组和模型配置。
3. 获准试运行后先在 API 设置 `STOCK_REFUTATION_ENABLED=true` 并重启，再在 Agent 设置同名变量为 true 并重启。API 同时开放内部写入及有权限的详情读取，已安装新客户端的用户可能看到结果。外部模型调用涉及证据传输和费用，先用合成事件验证。
4. 用新事件检查原归因成功、Redis 对应消息已 ACK、反证可按 result_id 查询。登录持有人重新打开详情检查原句、来源和历史，访客响应应省略 refutations。模型失败时原归因、推送和置信度应保持不变。App 可单独发版，旧服务不返回字段时隐藏面板。

## 回滚

先将 Agent 开关置 false，停止新任务，给在途任务预留最多 105 秒再重启。随后关闭 API 同名开关并重启，重新请求详情确认字段消失和原归因正常。若需紧急隐藏，先关 API，此时在途回写可能失败。保留表和历史。如需回退版本，按各服务上次稳定制品恢复，客户端可退至上版。
