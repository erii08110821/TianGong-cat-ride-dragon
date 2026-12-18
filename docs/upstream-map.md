# 上游映射与同步清单

2026-12-17 的 M0 记录以 `jlxzl/TianGong` v1.0.1（`05cba78`）为准。ZIP 快照缺少 Git 历史，重建的本地基线 `7596e76` 只用于比较内容。保留 [署名和许可](../NOTICE-FORK.md)。以下按当前源码职责定位，避免依赖行号。

| 区域 | 合并后要核对的入口 |
| --- | --- |
| 身份和热更新 | `plugin.json`、`src/core/fork-meta.mjs`、`settings.mjs`、`updater.mjs` 和 `release-package.mjs` 保持目标 Fork、来源拒收与跨源状态隔离 |
| 独立核心 | `packages/cat-ride-dragon/` 只依赖内置模块，`src/modules/cat-ride-dragon/` 注入策略、锁和蓝图授权 |
| 守卫和验收 | `src/hooks/dispatch.mjs`、`src/modules/quota-guard/`、`src/core/blueprint-evidence.mjs` 保留会话归属、只读隔离和外部作者证据 |
| 界面与诊断 | `src/ui/`、`src/sidecar/cat-ride-dragon-rpc.mjs`、`cdp-bridge.mjs` 复核异步读取、投影字段及敏感信息边界 |
| 分发 | `scripts/build.mjs`、`DEPLOY_FILES`、`REQUIRED_CORE_FILES`、路径白名单、两端安装脚本、`scripts/verify-distribution.mjs` 一并核对 |
| 版本 | `package.json`、`plugin.json`、`CHANGELOG.md` 与 `test/policy-drift.test.mjs` 所列六处回退版本保持一致 |

## 同步上游

1. 在新维护分支记录 Fork 和已核验上游标签的完整提交哈希。先核对共同祖先，真正的上游历史和 ZIP 快照分别验证。保留 M1 三步重放顺序 `db2c2df`、`d63d701`、`f38e022`。重放工具见 [本地验证代码](../test/helpers/m2-replay.mjs)。
2. 审阅上游标签间的差异，分批合并。解决冲突时保留独立版本线、更新源与防覆盖检查、规则和技能路由以及 MIT 边界。勿把上游发布渠道配置给 Fork 客户端。
3. 完成 [本地检查](../CONTRIBUTING.md)，全区间扫描，复验旧配置、热更新拒收、写回回滚与宿主加载。逐项记录同一提交的 Windows CI 与隔离宿主结果、缓存影响和回退入口。发布需另行授权。
