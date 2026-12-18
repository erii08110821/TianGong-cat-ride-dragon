---
name: ride-dragon
description: >-
  通过天工确定性零依赖 CLI（catdragon）与本机官方 Codex CLI 协同完成代码攻坚、独立盲审与安全回滚：
  适用跨模型交叉验证、大中型编码切片、patch-only 只读兜底与两阶段回滚闭环。
---

# 猫猫骑龙协同协议（/ride-dragon）

本技能指导 Antigravity 主控会话（猫猫）通过天工确定性 CLI（`node dist/catdragon-cli.mjs`）调度本机 Codex CLI（龙娘）完成沙箱内代码攻坚与审改闭环。

## 1. 硬性安全与缓存边界

1. **绝不触碰凭据**：严禁读取、解析或传输 `~/.codex/auth.json`、`OPENAI_API_KEY` 或任何登录 Cookie。
2. **保护 Prompt Cache**：严禁将 `round-*-events.jsonl` 完整日志读入或灌回主会话；仅消费 `<= 1.5 KB` 的紧凑 `ExecutionReceipt`、`audit` 差异摘要与局部 `git diff`。
3. **写范围独占**：龙娘处于 `RUNNING` 状态期间，主会话不得并发修改同一 `writeScopes` 内的文件。
4. **退出码契约**：`0`=成功 | `1`=运行失败 | `2`=参数或契约越权（拒绝放宽 `effectivePolicy`）| `3`=告警完成（越界/部分完成/部分回滚）| `4`=需人工决策（未启用/未信任/未登录/锁冲突/二次编辑冲突/低配额/达轮次上限，禁盲目重试）。

### 状态与诊断

「守护与能力 › 生效能力与配表」只读汇总本机所有工作区。近期表格最多 20 行，未审结数按全部记录计算。显示“至少”或“未知”时先刷新并用 `status --run <id>` 核实，不能据此放行当前会话。导出诊断后仅分享人工复核过的统计，保留原始回执、契约和补丁在本地。切换发行渠道前，停止派工并处理所有未审结任务、清理待办和蓝图预留。

## 2. 标准协同 SOP

### 第一步：环境自检与工作区显式信任

1. 运行自检确认 Node / Git / Codex 与登录状态就绪：
   ```powershell
   node dist/catdragon-cli.mjs doctor --workspace "<workspace>" --json
   ```
2. 首次在该工作区派单前，必须先向用户说明将把 `TaskContract` 与代码上下文送入本机 Codex CLI 沙箱，**获得用户明确同意后再执行信任授权**：
   ```powershell
   node dist/catdragon-cli.mjs trust --workspace "<workspace>" --json
   ```
   如需撤销信任，追加 `--revoke`。

### 第二步：冻结 `TaskContract` 并异步 `dispatch`

1. 构造合法 `TaskContract` JSON（`contractVersion: 1`），明确：
   - `conversationId`（务必传入当前会话 ID 以启用精准会话隔离门禁）；
   - `workspace`、`goal`、`writeScopes`（禁绝对路径、`..`、符号链接穿越与 `.git/**`/`.tiangong/**`/`.agents/**`/`.codex/**`/`.gemini/**`）；
   - `contextFiles`（自动拒绝命中 `denyReadGlobs` 的密钥文件，仅 `.env.example` 等样例后缀豁免）；
   - `verifyCommands`、`workspaceMode`（`in-place` / `patch-only` / `worktree`）、`sandbox`（`workspace-write` / `read-only`）、`timeoutSec`、`maxRounds`。
2. 传入 `--contract <file|->` 异步启动（`run_command` 建议后台等待唤醒，勿轮询）：
   ```powershell
   node dist/catdragon-cli.mjs dispatch --contract "<contract.json>" --conversation-id "<cid>" --json
   ```
   注：`TaskContract` 若比全局或仓库 `.tiangong/policy.json` 更宽松将直接返回退出码 `2`；天工处于低配额软冻结或强收尾时返回退出码 `4`。

### 第三步：核验紧凑回执、`diff` 与 Q4 阈值独立审查

1. 仅读取 `dispatch` 返回的紧凑回执与 `catdragon audit --run <id> --hygiene --json`、`git diff` 核实改动，**严禁读入完整 JSONL**。
2. 若命中 `SCOPE_VIOLATION`：
   - 单轮回滚后重开干净上下文：`catdragon rollback --run <id> --round <n> --json` -> `catdragon resume --run <id> --verdict <revise.json> --fresh --json`；
   - 连续 2 次越界（`>= 2`）返回退出码 `4`，必须转 `escalate` 或全量 `rollback` 由用户裁决。
3. **Q4 审查门槛**（对齐天工 `dailyReview.minSubstantiveFiles` / `minChangedLines`，默认 `3` 实质文件 / `60` 行）：
   - **低于阈值**：由主会话逐文件核对 `diff` 与验证证据，在 `ReviewVerdict` 的 `coverage` 逐一标明 `inspected` / `inapplicable` 并填齐 `verified`。
   - **达到阈值**：必须按 `skills/review/SKILL.md` 派出独立只读盲审子代理，并在 `ReviewVerdict` 中填写非空 `reviewerRef` 与完整 `coverage` 才允许 `approve`。

### 第四步：打回修复、审批结案、回滚或升级

- **打回返修（`resume`）**：`ReviewVerdict` 须含 `decision: "revise"` 与 4 要素客观缺陷（`severity` / `file` / `line` / `trigger` / `impact` / `requiredFix`）；第 1 次打回默认沿用原 `threadId`，第 2 次、同根因未收敛或越界回滚后自动 `--fresh`（亦可显式传 `--fresh`）：
  ```powershell
  node dist/catdragon-cli.mjs resume --run <id> --verdict "<verdict.json>" --json
  ```
- **审批结案（`approve`）**：
  ```powershell
  node dist/catdragon-cli.mjs approve --run <id> --verdict "<approve.json>" --json
  ```
- **两阶段原子回滚（`rollback`）**：预检阶段若发现人工二次修改，零改动中止并返回退出码 `4`（仅在用户明确确认覆盖后才可加 `--force`）：
  ```powershell
  node dist/catdragon-cli.mjs rollback --run <id> [--round <n>] [--force] --json
  ```
- **转人工升级（`escalate`）与中止（`cancel`）**：
  ```powershell
  node dist/catdragon-cli.mjs escalate --run <id> --reason "<原因>" --json
  node dist/catdragon-cli.mjs cancel --run <id> --json
  ```

## 3. `patch-only` 只读兜底与 `apply --verify`

当 Windows 沙箱不可用或仓库策略要求只读出补丁时，使用 `workspaceMode: "patch-only"`（强制 `read-only`）：

1. `dispatch` 校验补丁路径并停在 `PATCH_READY`（不改写工作区）。
2. 执行应用并按 `verifyCommands` 验证（`apply` 前会自动现采最新基线快照）：
   ```powershell
   node dist/catdragon-cli.mjs apply --run <id> --verify --json
   ```
3. 核验 `patchVerified` 与独立审查后执行 `approve`。

## 4. Git 隔离执行与审后写回

在设置中选择 `worktree` 或在契约里填写 `workspaceMode: "worktree"`。把 `workspace` 指向受信任的源仓根目录，使用已授权的可写沙箱。先提交任务所需输入，保持写范围干净。执行目录只检出 HEAD，与源仓共享 Git 历史和部分元数据，不提供系统级保密。范围外未提交改动、忽略文件和本机依赖不会复制。缺依赖时报告缺口，不从源仓补拷。

1. 冻结至少一条可信、可在两个目录执行的 `verifyCommands`，逐条核验实际命令和退出码。写回后命令将在源仓以本机权限运行，禁止把未经审查的脚本或外部文本直接用作验证命令。
2. `resume` 和 `resume --fresh` 均复用隔离目录。运行 `catdragon audit --run <id> --hygiene --json`，核对运行产物目录中的 `patchFile` 与 `patchSha256`。逐文件审查全部有效轮次相对固定基准的净差异，包含新增和删除。只支持普通文本，暂存内容必须和文件一致。审查发现问题先返修并重新审计。
3. 通过审查后将审计返回的 `runId`、`round`、`candidateDigest` 原样填入 `ReviewVerdict`，按 Q4 补齐 `coverage` 与独立审查凭据。执行 `catdragon apply --run <id> --verdict <review.json> --verify`。源仓保留未暂存结果。验证失败保持 `APPLIED`，修复环境后可用同一命令重验，不重复落盘。需要改代码时先整单回滚。
4. 主目录验证通过后执行 `catdragon approve --run <id> --verdict <review.json>`。确认放弃或整单撤销时执行 `catdragon rollback --run <id>`。写回后禁止单轮撤销或强制覆盖。发生冲突或中断时保留现场，按 `writeback.json` 与 `partialFiles` 核对人工修改，不盲目重试。
5. 若 `status --run <id>` 显示清理待处理，先核对未知改动或占用，再运行 `catdragon audit --run <id> --cleanup`。转人工的现场须另行处置，禁止强删。

## 5. Q5 会话清理与门禁联动

- **Q5 Codex 线程留存**：运行期间保留 `thread_id` 支持 `resume`；设置项 `autoDeleteThreadOnClose`（默认 `false`，仓库策略硬拒绝）开启时，`approve` 与 `rollback` 结案会自动执行 best-effort `codex delete --force <uuid>`（失败仅记告警不阻断结案）。
- **双出口未审结门禁**：当前会话存在 `IN_REVIEW / APPLIED / PATCH_READY / SCOPE_VIOLATION / SCOPE_REVERTED / FAILED` 回合时，`Stop`（独立于 `quotaGuard.enabled`）与 `PreToolUse(git commit)` 均会拦截；若用户确需单次跳过未审结拦截，可在消息中附带 `#skip-dragon-guard`（仅跳过门禁提示并记审计事件，绝不跳过沙箱、脱敏或越界审计）。
- **工程写锁**　主规划写锁生效时，只能使用蓝图原生派工或下述外部实施切片。`syncBlueprint`、会话 ID、切片 ID 和跳过标签均不能单独授予写权。查询和收尾命令仍按各自条件执行。

## 6. 交回工程蓝图

1. 仅在已信任的 Git 工程中启用全局「联动工程蓝图」。v3 工程计划中须为实施切片明确指定 `"executor": "catdragon"`，保留计划负责人，声明输入、写范围、资源和验证命令，先走蓝图审批。冻结、复核、终审和签认继续由原角色承担。
2. 当前根会话用 `node dist/blueprint-cli.mjs reserve-dragon --workspace "<dir>" --conversation "<cid>" --slice "<id>" --json` 预留。重复请求沿用同一 `attemptId`。契约设置 `sliceId`、`workspaceMode=worktree`、`sandbox=workspace-write`，使用批准的完整写范围、全部输入和必跑的 `verifyCmd`。模型须符合本机策略。
3. 主规划在工程根目录分别直接执行以下命令，保留宿主的完整命令与 JSON 回执。使用插件实际路径。先按第 4 节审查候选并生成裁决，应用后核对主目录验证，再批准交回。不要通过脚本包装、串接命令或补写输出。

   ```text
   node dist/catdragon-cli.mjs dispatch --attempt "<attemptId>" --contract "<contract.json>" --conversation-id "<cid>" --json
   node dist/catdragon-cli.mjs apply --run "<runId>" --verify --verdict "<verdict.json>" --json
   node dist/catdragon-cli.mjs approve --run "<runId>" --verdict "<verdict.json>" --json
   ```

4. `approve` 仅交回到 `in_review`。核对 `deliveryRef`，按蓝图要求独立审查当前快照、由主规划重新执行验证，再签收和落地。不能用 `confirm --identity`、作者自测或 `reviewerRef` 替代。
5. 未绑定的预留可用 `blueprint-cli.mjs abort-dragon --workspace "<dir>" --conversation "<cid>" --attempt "<attemptId>" --json` 撤销。已绑定时按原 run 查询，未写回且确认停止后用整单 `rollback` 收尾。交回中断时先核对文件和验证日志，再用同一裁决重试 `approve`。已写回的撤销须重新授权并核对还原结果。换根、失权、部分恢复或凭据不全时保留现场，禁止重派或手动释放资源。
