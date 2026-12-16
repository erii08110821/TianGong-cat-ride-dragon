---
name: swarm-playbook
description: >-
  天工（TianGong）依赖驱动工程编排手册（次级按需协议）：涵盖 v2 依赖驱动蓝图（.tiangong/swarm-blueprint.json）、
  主规划者零业务代码写锁、确定性蓝图 CLI（dist/blueprint-cli.mjs）、局部快照与精准下游失效、
  受控审改转修权（grant-repair）与不自证复核、AG 原生对齐（plan.json / monitor）、实机与视觉验收及可恢复工作集跨根接力。
disable-slash-command: true
---

# 天工依赖驱动工程编排手册

本手册为 `rules/AGENTS.md` 的次级按需细则，仅在进入多人可写工程编排前主动读取（审查方法论与证据门槛统一见 `skills/review/SKILL.md`，不在此重复）。

## 一、确定性 CLI 定位与统一退出码

按优先级定位插件内置 CLI（Windows 传路径统一用正斜杠）：
1. `%PLUGIN_ROOT%/dist/blueprint-cli.mjs` 与 `%PLUGIN_ROOT%/dist/relay-cli.mjs`；
2. `~/.gemini/config/plugins/tiangong/dist/blueprint-cli.mjs` 与 `relay-cli.mjs`。

下文简称 `<BLUEPRINT_CLI>` 与 `<RELAY_CLI>`。支持 `--text` / `--compact` 输出防刷屏紧凑视图与 `tg-done` 状态行；退出码：`0` 成功、`1` 错误/体检失败、`2` 用法错误、`3` 带告警完成（越界或建议换棒）、`4` 需人工决策门禁（禁原样盲目重试）。

## 二、核心角色边界与依赖驱动蓝图（v2）

### 1. 两类核心角色
- **主规划者（Coordinator）**：负责目标理解、只读摸底、蓝图拆解、契约与资源调度、冲突裁决、机检验收与合流交付。进入多人工程编排（`orchestration` 激活）后受**主规划者代码写锁**硬约束，**严禁直接修改任何工作区业务代码、测试、脚本或修补补丁**（即使仅剩 1 处缺陷、暂停或接力换棒后仍保持锁定，直到 `close` 收口；仅允许维护 `.tiangong/` 计划文件与 `plan.json`）。
- **工程师（Engineer）**：按能力档位（L1 / L2 / 独立复核）承接契约冻结、业务实施、受控缺陷修复、独立代码复核或专项视觉审查；`Research / Browser / Monitor` 按需调用，不作固定编制。

### 2. v2 依赖驱动蓝图结构（`.tiangong/swarm-blueprint.json`）
- **阶段组织交付，依赖决定开工**：保留 `phases` / `waves` 作为交付里程碑与汇报分组，但调度器按全图显式依赖求值，**允许不同阶段、不同波次的独立切片同时并行**，不等无关慢线。
- **关键切片字段**：
  - `kind`：`freeze`（契约/基线冻结切片；涉前端改版时同步锁定项目设计真相源 `.tiangong/design-system.md` / `DESIGN.md` 与 `skills/ui-craft/SKILL.md` 场景 Preset）| `implementation`（默认）| `integration`（合流/集成）| `verification`（专项验证）；
  - `writeScopes`：互斥可写范围（同批及在途写写互斥）；
  - `inputs`：显式只读输入（与在途写范围构成读写互斥，纳入局部快照关联集）；
  - `producesContracts`：本切片 `accepted` 后冻结产出的契约 ID（全局唯一生产方）；
  - `dependsOn`：上游切片 ID（等价 `accepted:<sliceId>`）；
  - `requires`：显式条件令牌数组，支持 `contract:<id>`、`accepted:<sliceId>`、`landed:<phaseId>`；无依赖时显式声明 `requires: []`、`dependsOn: []`（禁止隐式依赖或手工清依赖抢跑）；
  - `resources`：独占互斥资源键（如 `test-db:main`、`port:3000`、`build:dist`），全量满足才一次性预占，避免部分持有死锁；
  - `verifyCmd`：可机检的切片验收命令（由主规划者在当前快照上执行）。
- **可选顶层字段**：`acceptanceCriteria`（不可漂移的原始验收锚点，入指纹并自动透传执行板与接力首条 Prompt）、`orchestration`（`swarm | hybrid | subagent`）、`routingReason`、`kind: "research"`（纯只读调研自动豁免工程门禁）。

### 3. 确定性命令流
- **初始化与体检**（写 JSON 到临时文件后导入；`phases.length >= 2` 时自动生成并联动 `.tiangong/relay-state.json`）：
  ```powershell
  node "<BLUEPRINT_CLI>" init --workspace "<项目根>" --conversation "<根会话ID>" --file "<临时蓝图JSON>"
  ```
  - 体检全绿且无歧义/环境缺口直接置 `ready` 自动开干；有 `envCheck.gaps`、未确认降级或架构分叉自动锁在 `needs_confirmation`，经用户确认后执行 `approve` 解锁。
- **旧版 v1 安全迁移**（仅在无在途切片的安全点执行，先落盘可恢复备份，不自动把无证据的旧 `completed` 升格为 `accepted`）：
  ```powershell
  node "<BLUEPRINT_CLI>" migrate --workspace "<项目根>" --conversation "<根会话ID>"
  ```
- **全图调度查看与派工**：
  ```powershell
  node "<BLUEPRINT_CLI>" status --workspace "<项目根>" --compact
  ```
  - 按 `schedule.ready` 优先级（解锁下游数 → 剩余关键路径深度 → 就绪时间）跨阶段派工；`swarm.name` / `invoke_subagent.Role` 精确匹配切片 `owner`，不在工具参数另传 `writeScopes`。
  - 预占即记录 `attempt` 与 `resources`；拒绝或超时**绝不自动重派或释放**，先核实宿主成员与工作树再用 `confirm --attempt <ID> --status <confirmed|unconfirmed_timeout|aborted|retired>` 对账。
- **切片流转与局部快照**：
  - 工程师完工交回写权并采集局部快照（写范围 ∪ `inputs` ∪ 依赖契约 ∪ 仓锁，无关切片并发改动不误失效）：
    ```powershell
    node "<BLUEPRINT_CLI>" advance --workspace "<项目根>" --slice "<S1>" --status in_review
    ```
  - 独立复核清零且主规划者在当前局部快照上跑通 `verifyCmd` 后验收放行（若生产契约同步冻结，若产出新版本自动按依赖图精准失效受影响下游）：
    ```powershell
    node "<BLUEPRINT_CLI>" advance --workspace "<项目根>" --slice "<S1>" --status accepted --summary "<验证摘要>"
    ```
- **受控审改转修权（`grant-repair`）与替补接管（`reassign`）**：
  - 独立审查发现客观缺陷，需交由原工程师或另一名工程师定向修复时，先收回原写权并通过 `grant-repair` 授予限定在本切片 `writeScopes` 的修复权（自动触发受影响下游失效、并永久登记不可自证名单）：
    ```powershell
    node "<BLUEPRINT_CLI>" grant-repair --workspace "<项目根>" --slice "<S1>" --member "<工程师名>" --model "<模型ID>" --reason "<客观缺陷与file:line>"
    ```
  - 原成员确认退役失联时使用 `reassign --slice <S1> --owner <新成员> --reason <理由>`。
- **显式外部资源锁与精准失效**：`resource --action <acquire|release> --resource <键> --holder <ID>`、`invalidate --slice <ID> | --contract <ID> --reason <理由>`。
- **阶段收口与全工程闭环**：该阶段全部切片验收后，先执行 `advance --phase <P1> --stage review --status in_progress` 冻结阶段审查快照并完成独立终审/回归，再依次推进 `advance --phase <P1> --stage <review|verify|land> --status completed`（合流前跑 `check-scope` 核验越界），全工程结束后执行 `close`。

## 三、工作区双模式与 AG 原生协议对齐

- **`workspace: "inherit"`（Windows 默认优先）**：同在途切片写范围互斥、不并发 `build`/`test`/装依赖、工程师只落盘不动 Git 暂存区、共享契约由前置 `freeze` 切片先冻结。
- **`workspace: "share"`（按需隔离）**：仅在确需并发构建/压测或高风险隔离试验时启用；各自工作分支提交或暂存，未合并确认前禁止 `kill`。
- **AG 原生 `monitor` 与 `plan.json` 对齐**：
  - `monitor` 仅在多路并行实施波次按需单派（`[readonly]` + 锁定轻量模型）；工程收口时在公告板发 `[done] <summary>` 使其自然休眠，**除非用户明确要求，不要主动 `kill` `monitor` / `narrator`**（与 AG `native_swarm/SKILL.md` 一致）。
  - 仅在增派、改派或目标变化时增量更新 `<appData>/brain/<conversation-id>/.system_generated/swarm/plan.json`，按 1–6 条成果主线归组、累加保留已退役成员，不写入 `monitor` / `narrator`。
  - **防误唤醒约束**：仅确需唤醒主规划者时才在公告板消息开头带 `@` 前缀点名，非点名语境正文改称「主规划者」或无 `@` 的「Coordinator」。

## 四、独立审改、不自证放行与视觉验收

审查方法论、高信噪比 4 项证据门槛、既有代码耦合检查、前端静态扫描与自检清单统一以 `skills/review/SKILL.md` 为唯一规范源，编排层额外执行以下硬约束：

- **禁止自证放行**：凡实际写过该切片代码或经 `grant-repair` 获得过修复授权的成员，均不得签发该切片的最终复核通过；修复完成后必须交回写权（`in_review`）并由**全新独立工程师**在当前局部快照上复核。
- **只修客观缺陷、审查出方案、修复只落地与外科手术补丁**：新复核成员接收原始需求、工程规范、验收标准、当前完整相关差异与必要上下游契约，不默认继承上一轮主观判断；禁止因命名偏好或等价风格反复翻案。严格落实「审查出方案、修复只落地」：`Critical / Major` 缺陷须给出唯一拍板的修复规格（精确位置、根因路径、唯一方案、不可破坏不变量、可机检回归点），严禁开放式方向表述；定向修复工程师遵守缺决策退回规则（发现缺决策直接退回，不擅自拍板）、严格做最小外科手术补丁、逐项回填 `fixed / escalated`。实机或测试失败也须附精确现象、报错原文与期望标准并下发同款决策完备修复规格；审改循环不设硬轮次上限，直达 `0 Critical / 0 Major / 0 Minor`（同根因连达升级上限默认 2 轮即升 L1 根治）；返修复审同步做扩展复审与反证检查。
- **Swarm 公告板可见性诚实标注**：AG 原生蜂群所有成员共享公告板，新成员默认从队尾启动减少被动锚定，但仍具备读取历史板面的能力；系统审计自动检测 `read_board` 历史读取并统一标注为 `new_member_independent_review`，不对外宣称物理零可见。
- **独立复核协议、高上下文退役与干净 L1 终审保留**：只读独立审查员单派（`reviewer-N` / `final-N` / `recheck-N` / `visual-N`，首行 `[readonly]`，按 `codeReviewer`/`visualReviewer` 档位）；读取实际改动文件及 `git diff --stat` 后在公告板首行写 `TG-REVIEW <完整摘要> PASS 0/0/0` 或 `TG-REVIEW <完整摘要> FAIL`（视觉审查写 `TG-VISUAL <完整摘要> PASS`）。单次返修提示词与变更上下文应保持紧凑（如控制在 3,500 字内精要锚点），进入预计超 10 分钟的干净 L1 终审或浏览器实机复拍前，上下文已超 `150K` tokens 的待命修复工程师应先退役再按需轻装重派，避免冷启动重读浪费。在新审改机制经真实 A/B/C/D 对照实验验证通过前，大波次（>500 行）或 ≥2 轮修复后继续保留全新干净 L1 终审（`final-N`）。
- **先代码后视觉、零对话解耦**：涉及前端/UI/3D 时，代码复核清零后再由 `browser` 多断点（`375px` / `1024px` / `1440px`）拍图并核查控制台，独立视觉审查员仅看截图与控制台，不读大段源码，按图底对比度、视觉层级、非纯色编码、光学对齐与防抖、四态与零结果救援、容器防溢出 6 维输出可复测结论。

## 五、暂停恢复与可恢复工作集接力

- **暂停与恢复**：临时暂停执行 `blueprint-cli pause`，恢复执行 `blueprint-cli resume` + `status` 核对在途租约与差异；暂停/恢复均不解除主规划者代码写锁，不以超时自动退役成员。
- **跨根自动接力（`/relay`）**：多阶段蓝图自动绑定 `.tiangong/relay-state.json`。仅当全图无 `in_progress` 切片、无在途/待核实可写尝试、本代际已产出可验收成果且触达换棒红线（默认 `300K` / 末项 `380K` / `1` 次压缩 / `35` worker）时，执行 `node "<RELAY_CLI>" handoff --workspace "<项目根>"`：递增 `generation`、冻结旧根只读权、保持主规划者代码写锁、并向新会话注入「可恢复工作集」（审批指纹、已冻结契约、已验收摘要、待复核/阻塞项与下一批全图就绪候选）。
