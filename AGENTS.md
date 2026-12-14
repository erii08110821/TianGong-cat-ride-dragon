# 天工（TianGong）项目开发指南

本文件仅用于指导本源码仓库的日常开发与发版；随插件分发给最终用户的全局常驻规则位于 `rules/AGENTS.md`，修改时注意区分，避免混淆。

## 发版与版本号定级评估

每次准备发版前，必须先审视自上个标签以来的全部改动（`git log <上个tag>..HEAD`），综合当前版本累计演进与本次改动体量，评估应升级**修订号（Patch）**、**次版本号（Minor）**还是**主版本号（Major）**，严禁习惯性每次发版都无脑递增二级版本号（`0.x.0`）导致次版本号过快膨胀：

- **修订号 Patch（`x.y.Z`，如 `0.7.1`）——日常默认首选**：适用于 Bug 修复、界面/状态机稳定性修正、规则或文案微调、边界加固、测试补齐与局部性能优化；只要未引入全新独立功能模块且无破坏性变更，一律优先升 Patch。
- **次版本号 Minor（`x.Y.0`，如 `0.8.0`）**：仅当引入完整的新增功能模块、重要新能力或面向用户的显著新特性（且保持向后兼容）时才递增 Minor，并将 Patch 归零。
- **主版本号 Major（`X.0.0`，如 `1.0.0`）**：发版前需同步评估当前整体功能是否已达到架构稳定里程碑，或本次改动是否包含不兼容的重大演进（如配置结构、协议或目录布局破坏性变更、正式告别 `0.x` 阶段）。天工空闲静默热更新同样支持跨主版本号升级，完成后会在客户端自动弹出更新说明；若存在需人工介入的破坏性迁移步骤，应在 `CHANGELOG.md` 醒目写明并在发版汇报中同步说明。
- **自主评定并直接发版**：收到发版指令后，按上述三档口径自主评定版本号并直接更新 `package.json`、`plugin.json`、`CHANGELOG.md` 及代码中的 `FALLBACK_VERSION`，完成构建、测试、提交与打标推送，无需发版前停下等待确认版本号；发版结果中说明所选版本号与判定依据即可。其余发版与脱敏硬约束见 `.agents/rules/release-conventions.md`。

## 开发与本地部署边界

- 本仓库是插件源码目录，Antigravity 实际加载的是插件运行目录（`~/.gemini/config/plugins/tiangong`）。
- **缓存敏感分发项判定口径**：插件分发内容中，会直接进入 Antigravity System Prompt、导致现存热缓存老会话在下一轮重算前缀缓存的改动包括三类——`rules/AGENTS.md` 任意变动、`skills/*/SKILL.md` 的 frontmatter（`name` / `description`）变动或技能增删、`mcp_config.json` 或 MCP 对外工具清单变动；其余纯代码/UI/Hook/Sidecar/文档改动（如 `dist/hook-dispatch.mjs`、`dist/sidecar.mjs`、`sidecars/*`、仅改 `SKILL.md` 正文、`README.md`、`plugin.json`）不影响现存会话缓存。
- **改动完成后必报缓存影响**：每次优化或功能实现完成后，必须在汇报中明确说明本次变更是否触及上述缓存敏感项、是否会影响现存活跃会话的 Prompt Cache，便于判断是否可直接发版。
- **勿因过度担忧缓存而降级设计**：正式更新已有空闲热更新守卫避开活跃会话，不会在开发期反复重建缓存。**凡需要最高约束权重且抗上下文压缩的核心长期行为协议，应直接写入 `rules/AGENTS.md`**（仅把动态模型、开关态与运行时状态留在 `SessionStart`），不得为追求「零缓存敏感改动」而将核心规则降级塞入 `SessionStart` 导致遵从度与抗压缩能力下降。
- **正式更新一律走发版与正常更新渠道**：后续所有面向本机的非测试性质更新，统一通过正式发版（GitHub Release）并由天工自身正常更新渠道（空闲自动热更新或面板点击更新）完成升级，保持本地运行版本与发布版本严格一致，同时自动避开活跃会话保护缓存。
- **`npm run install:plugin` 仅限无缓存影响的本地测试**：仅在明确属于测试性质验证且经确认时才允许使用，严禁在开发改完后顺手覆盖；**测试性质更新严禁覆盖任何会影响现存会话缓存的内容**（只要本地插件运行目录与工作区之间在上述三类缓存敏感项上存在差异，禁止执行测试性覆盖安装，须等正式发版走正常更新渠道）。
- 仅在仓库内改代码并运行 `npm run build` / `npm test` 不会影响本机其他活跃会话的 Prompt Cache。
- 新增面向分发的文件时，须同步检查 `src/core/release-package.mjs`（`DEPLOY_FILES` 与路径白名单）及 `scripts/install.ps1`；本文件（仓库根目录 `AGENTS.md`）不参与插件打包分发。

## 目录与模块分工

- `src/core/`：配置、状态、审计事件、跨进程原子文件锁、Antigravity 本地数据库解析、额度采样（`quota-sampler.mjs`）、缓存监测（`cache-monitor.mjs`）与静默热更新（`updater.mjs`、`release-package.mjs`）。
- `src/hooks/`、`src/modules/quota-guard/`：统一钩子调度器与额度守卫、防切 3P、冷启动熔断、Swarm 审改门禁规则。
- `src/mcp/`、`src/modules/dev-servers/`：MCP 服务端与本地开发服务器托管（双源配置、框架探测、端口顺延、进程树守护、环形日志）。
- `src/sidecar/`：Native Bridge Sidecar（本地控制服务、CDP 桥接、右侧会话概览注入客户端 `overview-client.js`、左侧栏原生面板 `sidebar-panel.js`）。
- `src/ui/`：左侧栏主面板界面源码（构建时内联至 Sidecar 产物）。
- `rules/AGENTS.md`、`skills/`：随插件分发给用户的常驻规则与按需技能。
- `scripts/`、`test/`：构建/发版/安装脚本及基于 `node:test` 的全量单测。

## 常用命令与代码门禁

- **构建**：`npm run build`（经 `esbuild` 输出自包含的 `dist/*.mjs`；插件最终分发包零 `node_modules` 运行依赖）
- **日常验证**用 `npm run test:quick`，覆盖记忆、钩子、MCP 和界面等核心路径。
- **关联验证**用 `npm run test:related`，默认读取相对 HEAD 的工作区变动和未跟踪文件。可用 `npm run test:related -- src/core/number-format.mjs` 指定一个或多个文件，覆盖自动选择范围。加 `--list` 可预览，例如 `npm run test:related -- --list`，不构建也不跑测试。
  - 关联验证沿本地导入关系反查，并补充产物和界面的映射。无改动时跑快速回归，遇到全局配置变动、删除、无法解析或没有映射的文件时回退全量。动态加载可能无法完整推断。
  - 单个文件可用 `npm run test:related -- test/core.test.mjs`。快速及关联验证会刷新 AG 产物。
- **阶段验收与发版**仍须先 `npm run build` 再 `npm test`。全量自动纳入所有 `test/*.test.mjs`，全新环境计时单独运行，两批均须通过。所有入口均预载测试目录隔离脚本。
- **发版打包**：`npm run build:release`
- **本地测试部署**：`npm run install:plugin`（仅限明确测试性质验证、且不涉及缓存敏感项差异时使用；正式更新统一走发版与天工正常更新渠道）
- **实现约束**：
  - `src/core/`、`src/modules/`、`src/sidecar/` 保持零第三方运行时依赖（仅使用 Node.js 内置模块），全链路遵循 Fail-Open，不阻断宿主正常运行。
  - `src/sidecar/overview-client.js` 与 `src/sidecar/sidebar-panel.js` 严格禁止 `innerHTML` / `outerHTML` / `insertAdjacentHTML`，禁止 emoji，源码为 UTF-8 无 BOM；`overview-client.js` 样式类名必须统一以 `.tg-srv-` 开头。
  - 单元测试必须传入独立临时 `dataDir` / `PLUGIN_DATA`，严禁读写或污染本机真实插件数据目录。
