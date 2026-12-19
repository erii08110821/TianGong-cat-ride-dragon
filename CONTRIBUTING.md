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

在完整历史的干净检出运行 `node test/helpers/m2-acceptance-runner.mjs --gate regression`。保留 ZIP 初始化仓时沿用 `7596e76` 到 `f38e022` 的路径。独立 Fork 检出须先核对远端 main、标签与上游 `05cba78`，用 `git fetch --no-tags <本地重放源仓> HEAD:refs/heads/zip-source` 导入完整源历史，按序逐个重放到新分支。仅在本地保留 zip-source。G6 逐步核对父提交、文件和模式，使用对应的第三个目标提交作为 M1 基线。Windows 仍需先设置上述 Git PATH。

G0 先为更新测试构建本轮产物。G6 顺序复跑 G0–G5，再独立构建、全测、打包、审计并提取严格发布说明，最后执行 R1–R5 和源码检查。R5 会再次运行全量测试。请预留两轮测试时间。报告 `coverage/m2-reports/m2-regression.json` 的 `evidence` 指向本轮子报告目录。核对退出码、各项状态与候选树，尤其要检查两轮计数、产物摘要和清理结果。真实 Codex、远端流水线及宿主加载另行验收。

## 真实 CLI 验收

取得合成样例、临时仓授权与模型额度许可后，在刚通过 G6 的同一干净检出使用独立终端运行 `node test/helpers/m2-acceptance-runner.mjs --gate codex-e2e --allow-real --model <模型名>`。请先用官方 CLI 确认可用模型，填写已获准的名称。R6 旧入口也支持 `--model`。Windows 使用非提权沙箱，R6 在每例合成仓的独立工作树内执行。逐步核对原仓及其暂存区、Git 配置与工作树登记，结束后移除本例工作树。Windows 沙箱可能改变 Git 配置的访问权限元数据，直接在普通仓内运行仍会触发保守的越界检查。保留 CLI 自身的登录环境，不加载单测预载，不设置模拟 CODEX_HOME。真实 CLI 只接收本轮临时仓，蓝图宿主使用隔离模拟，不能代替 G8。

入口校验 G6 报告、提交、目录树和分发包后顺序运行 R6 五项与 T1–T3。核对 `coverage/m2-reports/m2-codex-e2e.json` 和同名 `.sha256`。首项失败或中断后停止，检查失败项和清理计数。保留的临时目录及线程清单只用于本机恢复，不上传。旧入口 `node test/helpers/p2-acceptance-runner.mjs --gate codex-e2e` 单独执行 R6，也消耗模型额度，不能拼接进 G7。

## 提交与发布核对

1. CI 与 G8 仅验收 Windows。Node 24 执行构建、两批全量测试、源码和变更区间静态审计、G5。Node 22.13.0 另验核心。保留两份同一提交的脱敏摘要，真实宿主加载须在隔离的 Windows 用户或虚拟机另行取证。
2. 发布前评估上个标签以来的全部变化。同步两个根清单、六个回退版本和 CHANGELOG，严格提取当前版本说明。检查 `rules/AGENTS.md`、技能增删及 frontmatter、MCP 配置与工具清单，披露缓存影响。首发还须核对历史重放、对应源码与许可。
3. 维护者先在目标 Fork 配置受保护的版本标签，以及 `release` 环境的必需审核人与标签限制。手动运行默认只验证。获准发布后只接受与版本及同一提交匹配的已有受保护标签。发布作业只下载校验过的资产，不覆盖既有 Release。核对 ZIP、bundle、SHA256 和对应标签源码的回读结果。

Please submit focused changes with a failing regression case, cleanup checks and cache impact. Use the commands above in a clean checkout. Keep the standalone core free of plugin imports and external runtime dependencies. See [Security](SECURITY.md) for private reports.
