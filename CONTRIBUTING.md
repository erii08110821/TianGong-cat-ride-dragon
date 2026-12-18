# 参与开发 / Contributing

先阅读 [仓库开发指南](AGENTS.md)、[审查清单](docs/review-checklist.md) 和 [上游映射](docs/upstream-map.md)。用小范围分支提交可复验的行为变化、失败用例、清理验证和缓存影响。独立核心保持 MIT 与零反向引用，插件集成遵守根目录 GPL-3.0-only。请勿提交真实会话、凭据或本机路径。

## 本地复验

使用 Node 24 与干净检出。Windows PowerShell 依次运行

```powershell
$env:PATH = "C:\Program Files\Git\cmd;$env:PATH"
& 'C:\Program Files\nodejs\npm.cmd' ci
& 'C:\Program Files\nodejs\npm.cmd' run build
& 'C:\Program Files\nodejs\npm.cmd' test
& 'C:\Program Files\nodejs\npm.cmd' run build:release
node scripts/verify-distribution.mjs
node test/helpers/m2-acceptance-runner.mjs --gate distribution
node --import ./test/helpers/isolate-tiangong-home.mjs scripts/ci-audit.mjs (git rev-parse HEAD)
```

macOS 和 Linux 在仓库根目录运行

```sh
npm ci && npm run build && npm test && npm run build:release
node scripts/verify-distribution.mjs
node test/helpers/m2-acceptance-runner.mjs --gate distribution
node --import ./test/helpers/isolate-tiangong-home.mjs scripts/ci-audit.mjs "$(git rev-parse HEAD)"
```

区间审计请把最后一个参数替换为合并基线的完整提交哈希。先暂存待验文件并单独检查未跟踪文件。单测使用隔离预载和临时数据目录。G5 从新构建打包并在临时目录检查 CLI、Hook、Sidecar 和 RPC，报告在 `coverage/m2-reports/m2-distribution.json`。禁止把真实订阅、登录态或日常宿主插件当成测试夹具。

## 本地集成验收

在包含本地 M1 重放历史和 `f38e022` 基线的工作区运行 `node test/helpers/m2-acceptance-runner.mjs --gate regression`。先检查未跟踪文件并暂存候选改动，以便把报告绑定到可提交的 Git 树。Windows 仍需先设置上述 Git PATH。

G6 顺序复跑 G0–G5，再独立构建、全测、打包、审计并提取严格发布说明，最后执行 R1–R5 和源码检查。R5 会再次运行全量测试。请预留两轮测试时间。报告 `coverage/m2-reports/m2-regression.json` 的 `evidence` 指向本轮子报告目录。核对退出码、各项状态与候选树，尤其要检查两轮计数、产物摘要和清理结果。真实 Codex、远端流水线及宿主加载另行验收。

## 提交与发布核对

1. CI 在 Windows、Ubuntu、macOS 用 Node 24 构建并跑两批全量测试、源码和变更区间静态审计、G5。Ubuntu 另用 Node 22.13.0 检查核心。各平台单独保留摘要。真实宿主加载须用隔离用户或虚拟机另行取证。
2. 发布前评估上个标签以来的全部变化。同步两个根清单、六个回退版本和 CHANGELOG，严格提取当前版本说明。检查 `rules/AGENTS.md`、技能增删及 frontmatter、MCP 配置与工具清单，披露缓存影响。首发还须核对历史重放、对应源码与许可。
3. 维护者先在目标 Fork 配置受保护的版本标签，以及 `release` 环境的必需审核人与标签限制。手动运行默认只验证。获准发布后只接受与版本及同一提交匹配的已有受保护标签。发布作业只下载校验过的资产，不覆盖既有 Release。核对 ZIP、bundle、SHA256 和对应标签源码的回读结果。

Please submit focused changes with a failing regression case, cleanup checks and cache impact. Use the commands above in a clean checkout. Keep the standalone core free of plugin imports and external runtime dependencies. See [Security](SECURITY.md) for private reports.
