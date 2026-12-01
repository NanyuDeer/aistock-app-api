-- 039: 删除已废弃的 V4 影子链路三张表
--
-- 背景（2026-12-01）：
--   * 智慧大脑 V4 已整体废弃（Python 侧 brain_v4/ 已物理删除），新链改用本地 JSON 归档
--     （aistock-agent-py 的 common/run_archive.py），不再写数据库；
--   * app-api 侧 brain-v4 模块与 `/internal/brain-v4/*` 路由已一并移除，
--     `registerSnapshotFetcher` 零调用，`POST /snapshots` 从未真正工作；
--   * 前端与部署脚本零引用。
--
-- 幂等：使用 IF EXISTS，可在部署时重复执行；`brain_run_archives` 的 DDL 已移出本仓库，
-- 在已清理环境不存在，IF EXISTS 保证安全。

DROP TABLE IF EXISTS brain_v4_comparisons;
DROP TABLE IF EXISTS brain_v4_runs;
DROP TABLE IF EXISTS brain_run_archives;
