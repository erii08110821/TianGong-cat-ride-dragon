# 天工（TianGong）仓库代码审查自检清单

本清单随仓库版本管理，由 `/review` 技能及日常/Swarm 审查专家自动装载核对。每条均来自真实线上/发布后审计暴露出的架构暗病；后续排查出新类型隐患后，须在修复同轮向本清单追加 1 条精炼防回归条目。

## 1. Sidecar 进程、事件循环与热更新时序

- **严禁在 Sidecar 主事件循环中同步执行耗时外部命令**：所有 `git status`、`git diff` 或可能扫描大目录的操作在 Sidecar RPC / 定时轮询中必须使用异步调用（如 `execFileAsync`）并配 TTL 缓存；`git status --porcelain` 禁止全局 `-uall`（易触发大仓库 `ENOBUFS` 与数秒卡顿），确需展开 `.claude/` 时仅对其做定向子探测；Git 状态查询异常时对脏树校验必须 Fail-Closed，绝不误报为空数组。
- **Sidecar 自重启与在途 RPC / 状态广播的竞态**：触发热更新自重启前，必须等待 `restartFn()` 落盘 `restarted` 并经 `onAfterRestart` 回调再退出，且留足 WebSocket RPC 响应刷出余量；即将自重启时跳过提前的 `update-state-changed` 推送，防止前端弹窗短暂闪现又重弹。
- **跨窗口更新并发锁与轮询去重**：`runUpdateCheck` 在存在活跃更新锁（`downloading` / `verifying` / `installing`）时不得覆盖状态，且必须在 `await` 网络请求返回及 `catch` 分支写盘前二次复查锁与最新状态以防范 TOCTOU 覆写；本地 RPC 写回 `update-state.json` 后须同步刷新 `main.mjs` 的文件指纹缓存，并在不自重启分支的延迟重启回调中补推 `needsManualRefresh` 状态；不兼容未来主版本 bundle 须记录退避版本，避免每 6 小时无限重下载。
- **异步聚合路径不漏写 LRU 缓存**：凡拆分为同步/异步双入口的视图聚合器（如 `readSessionFleetAsync`），在 `skipCacheWrite: true` 跳过内层写缓存后，外层必须在全部合法分支（含无蓝图/无附加元数据分支）统一回写 LRU 缓存，且局部子缓存键须纳入状态 `updatedAt` 防改后读脏。
- **大文件读取上限**：离线更新日志（`CHANGELOG.md`）读取须按头部前缀定长读取（如 256KB），绝不因整文件超过单次字节上限直接返回空字符串。
- **隔离测试 Sidecar 的 CDP 环境变量**：本机实机自测隔离 Sidecar 必须设置 `ANTIGRAVITY_CDP_PORT_FILE` 指向临时不存在路径，严禁误连宿主真实 Antigravity 窗口。

## 2. 客户端多脚本共存、键盘与焦点边界

- **多脚本捕获期键盘/焦点冲突**：凡新增或修改 `<dialog>` 弹窗、抽屉或快捷键监听，**必须同时核查全部三个宿主注入客户端脚本**（`src/sidecar/sidebar-panel.js`、`src/sidecar/session-tabs.js`、`src/sidecar/overview-client.js`）：
  - 顶层更新说明弹窗打开时，捕获期 `Escape` 与全局快捷键（如 `Ctrl+Alt+K`）必须让权给顶层 `<dialog>`；
  - 后台异步触发的自动弹窗（如更新说明 `whats-new`）在用户聚焦 `<input>`/`<textarea>`/`contenteditable` 输入期间必须延后弹出；失焦触发须通过 `setTimeout` 延后一个完整点击周期（严禁在 `blur` 同步栈直接 `showModal()`，否则同一次点击随后的 `click` 会触发遮罩轻触秒关），自动更新弹窗须设 `closedby="closerequest"`，且打开时焦点不得自动落在确认关闭按钮上防止误按 Enter/Space 永久吞掉提示；
  - 独立滚动容器须设 `overscroll-behavior: contain`，外部链接打开失败须给出明确错误反馈。
- **冷静技术与 5 级打扰梯度**：天工前端提示与门禁干预严格按轻重分级匹配对应载体，严禁越级弹窗强抢焦点打断用户主心流：
  - **L1 外围静默角标**（状态点、数字角标、版本提示点）-> **L2 行内提示**（局部状态标签、上下文显性化卡、`aria-live="polite"` 静默保存态）-> **L3 轻 Toast**（非阻塞短暂确认、`2–4s` 自动消退）-> **L4 横幅**（局部告警或降级横幅，带直接操作入口）-> **L5 阻断弹窗 / Hook 硬拦截**（仅限高危不可逆确认、无法绕过的约束或必读主版本更新弹窗）。
- **天工前端交互四基线（`src/ui/*` 与 `src/sidecar/*`）**：
  - **日志 `nearBottom` 滚动锚定**：实时日志刷新追加前必须判断用户当前是否处于贴底态（如 `scrollHeight - scrollTop - clientHeight <= threshold`）；仅贴底时才自动滚底，用户在上方翻阅历史日志时严禁强行顶回底部；
  - **`150ms` 防闪烁加载延迟**：异步拉取或切换视图时，加载态遮罩/骨架须延迟 `150ms`（`150–200ms`）再显示；请求完成、失败、取消或容器销毁时必须立即 `clearTimeout`，严禁迟到定时器覆写已就绪视图；
  - **Shadow DOM 弹窗 / 抽屉焦点归还**：侧栏 `<dialog>`（如日志弹窗、文档预览弹窗）及宿主注入浮层/预览抽屉打开前须记录原触发元素（穿透 `shadowRoot.activeElement` 并校验 `isConnected`），关闭或按 `Escape` 退出后将键盘焦点安全归还至原触发按钮；
  - **零结果一键清除筛选救援**：凡带关键字搜索或条件筛选的列表/表格（如守护事件表、会话列表、日志流、工具/文件清单），必须区分「全量无数据」与「筛选条件无匹配」，后者的空态须提供一键「清除筛选/重置条件」救援按钮直接恢复视图。
- **安全与打包门禁**：`src/sidecar/*` 与 `src/ui/*` 严禁 `innerHTML` / `outerHTML` / `insertAdjacentHTML`、严禁 emoji、`overview-client.js` 样式前缀统一 `.tg-srv-`；所有面向客户端内联的脚本须走 `scripts/build.mjs` 压缩与安全断言，留意 `dist/sidecar.mjs` 体积膨胀。
- **左侧栏新增表格与主题令牌同步**：凡在 `src/ui/index.html` 新增面板表格，必须同步登记至 `src/ui/styles.css` 的公共表格样式组、`@container (width < 600px)` 卡片堆叠组与 `--label-1..6`，首列单元格使用 `<th scope="row">`；状态色值一律复用既有宿主主题变量（`--success`、`--warning`、`--danger`、`--accent`），禁止引用未定义的 CSS 自定义属性。

## 3. Hook 门禁链、会话隔离与多工作区归属

- **猫猫骑龙验证命令回执**　执行、写回、交回及重放共用同一命令匹配规则。用桌面 PowerShell 包装的回执跑完整交回，核对末次失败覆盖先前成功，拒绝拼接命令和未知启动器。

- **猫猫骑龙审后写回**　新增文件在基准索引中缺席，不能据此推断已暂存。核对候选摘要、全量覆盖、两端实际命令回执和写锁。验证冲突整批零写入，中断只恢复仍匹配写后指纹的文件，重验不重复写回。
- **猫猫骑龙隔离目录**　分别核对源仓、实际执行目录、Git 登记与归属记录。续跑不得切回源仓，回滚与检出必须使用一致的换行转换。模拟仅暂存改动、目录被替换和 Git 锁冲突，确认未识别的变更及其他工作树不会被清理。
- **猫猫骑龙主规划写锁**　同时核对 Hook、直接 CLI、已存任务的 `dispatch`、`resume` 和 `apply`。开关、会话 ID、旧根、子代理或切片 ID 均不能单独授权。策略解析和快照之后复查真实源工作区，验证拒绝时不启动执行器、不写回，不误拦收尾或同窗口其他已绑定工程。
- **面板统计与诊断导出保持只读**。运行索引触顶时以独立样本核对跨工作区去重、归档边界和分页前计数，对比扫描前后的文件字节。扫描不全时标明下界，刷新与切页后丢弃旧响应。诊断需同时检查配置、守卫事件、内存结果与落盘文件，避免另一路重新带入路径、命令或运行标识。
- **外部切片按交付记录对账**。验收时同时核对当前快照、逐文件写回、两端验证、原根会话的成功命令和独立审查。覆盖命令回执的紧凑与多行 JSON、丢失确认后同一裁决重试、换根重放、撤销中断。确认通用 `confirm`、资源释放、跳过标签和重复派工均不能取得或转移外部写权。
- **空 `CONVERSATION_ID` 禁止通配匹配**：蓝图、接力与 Stop 门禁绝不可用 `if (activeId && activeId !== convId)` 放任空 `activeId` 通配误拦同仓库无关单会话；CLI 未透传环境变量时须显式回落至状态内 `activeConversationId`，且 Hook 提示命令须显式附带 `--conversation`。
- **多工作区路径解析优先级**：`resolveBlueprintPath` 与 `resolveRelayStatePath` 必须优先尊重当前会话已存在的绑定记录，再扫描 `workspacePaths`，防止误读列表首仓库的无关状态文件；工作区存在其他会话残留蓝图时必须要求重新初始化。
- **Hook 门禁链上下游豁免与防死锁**：
  - 修改任一门禁时，必须按完整顺序核对 `Stop`（Gate 0 蓝图 -> Gate 1 Swarm 审改 -> Gate 1.5 日常审查和 Gate 2 实机验证（分别核验、独立记账、合并提醒）-> Gate 3 接力）与 `PreToolUse` 全链：确认 `research` 蓝图、已完成的 `review` 阶段（含 `close` 闭环为 `completed` 且全阶段 `review` 已 `completed/skipped` 的蓝图，未审强关不得豁免）、`final-auditor`/`audit` 终审员命名（且严禁误把 `audit-log-writer` 等含 `audit` 业务实施员放行）、活跃 Swarm、低配额保护区（防与禁新派子代理死锁）以及 `#skip-*` 逃生口不会互相打架；
  - **`PreToolUse -> git commit` 门禁顺序与防死锁**：提交命令须严格先执行 `repo-hygiene` 零耗时硬伤阻断（拦截凭据、`conversation://`、Bidi 隐藏字符、JSON BOM、`SKILL.md` 损坏与带 remote 仓库个人绝对路径；逃生口 `#skip-hygiene`，同批次防死锁上限 `maxInterceptsPerBatch` 默认 `1`，并豁免子会话与定时自动化），放行后再执行 `daily-review` 独立审查门禁（`maxInterceptsPerBatch` 默认 `2`，逃生口 `#skip-review`，同时并轨 `repo-hygiene` 警告线索与前端静态扫描线索）；
  - 阶段接力硬闸在多阶段工程蓝图当前 Phase 已进入半途实施（`freeze`/`build` 进行中且 `land` 未完成）且未撞被动压缩时，严禁把上一 Phase 的完成态误判为换棒边界导致半途误杀；
  - 批量派工（`swarm.add` 带 `tasks` / `n`）不得绕过 Wave 0、写范围冲突与角色校验。
- **演进数据三方读写隔离与并发回归**：Hook 进程写演进数据只允许追加 `pending-signals.jsonl`，严禁打开 `evolution.db`（Hook 仅只读 `memory-index.json`）；Sidecar 写 `evolution.db` 前须校验 `evolution.db.exclusive` 独占锁并让步跳过；新增 SQLite / 数据库模块必须附带并发写入与幂等单测。
- **新增 SQLite 模块声明单写者、预算与降级测试**：凡新增 SQLite 存储模块，必须明确声明单写者边界、分片/容量预算与自动裁剪策略，并为特性降级路径（如 FTS5 不可用降级）提供确定性自动化测试。

## 4. Schema 演进、分发白名单与编码规范

- **新增分发文件同步三处**：凡新增随插件分发的文件（`skills/`、`rules/`、`dist/` 等），必须同步核对 `scripts/build.mjs`（如属 `dist/*.mjs` 产物）、`src/core/release-package.mjs`（`DEPLOY_FILES` 与路径白名单）、`scripts/install.ps1`（`$files`）与防漂移单测（`test/policy-drift.test.mjs`）；特别注意 `dist/hygiene-audit-cli.mjs` 在接入发版打包时须确保三端同步且 `REQUIRED_CORE_FILES` 完整登记。
- **Windows 编码硬红线**：`scripts/install.ps1` 必须保留 UTF-8 带 BOM；所有 JSON、`.mjs`、`.ts`、`.js`、`.md` 必须 UTF-8 无 BOM；提交、文档与测试零本机绝对路径与隐私信息。
- **缓存敏感项准确披露**：凡触及 `rules/AGENTS.md`、`skills/*/SKILL.md` frontmatter 或 `mcp_config.json`/MCP 工具清单的改动，汇报与发版说明必须如实声明缓存影响，且禁止用 `npm run install:plugin` 直接覆盖本机运行目录。

### 猫猫骑龙分发

- 以同一提交复验 Windows CI 和隔离宿主、显式文件清单和提交区间，核对扫描数和测试计数。
- G5 从新构建检查 ZIP、bundle、SHA256、来源、完整 JSON 体积、逐文件内容与隔离启动清理。真实宿主加载单独取证。
- 核对双语指引、许可与缓存影响。发布作业只消费受保护标签的既有产物，验证权限和环境审核配置。
