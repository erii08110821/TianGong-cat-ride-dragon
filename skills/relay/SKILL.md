---
name: relay
description: >-
  执行天工（TianGong）多阶段长任务自动接力流程：通过 .tiangong/relay-state.json 与确定性 CLI（dist/relay-cli.mjs）
  按质量优先阈值评估水位，并在干净提交边界调用原生 ConversationService/CreateConversation 自动拉起同项目同模型的全新干净会话，
  携带固定宪章文件、施工蓝图与交接板无缝换棒，避免超长会话连续被动压缩与记忆腐蚀。
---

# 天工多阶段自动接力（/relay）

**适用与隔离边界**：
- 仅用于**跨多阶段、跨天、有明确外置规范与阶段表的大型长跑工程**（如 P1 -> P2 -> P3 -> P4 无人值守或长周期实施）。
- **与 Swarm 蓝图自动联动**：使用 `/swarm` 初始化包含 `≥2` 个大阶段的 `.tiangong/swarm-blueprint.json` 时，天工蓝图 CLI 会**自动生成并绑定 `.tiangong/relay-state.json`**，并在阶段收口触达换棒红线时由 `PreToolUse(swarm.add)` 拦截老会话继续硬扛开下一阶段，无需再手工单独执行 `relay-cli init`。非蓝图/单会话多阶段长跑仍可按本手册手动 `init`。
- **绝不对日常交互会话或高耦合探索式开发强制拆会话**；未绑定 `.tiangong/relay-state.json` 的普通会话，天工接力 Hook 保持完全静默。
- 临时合盖通勤、回来仍留本会话请用 `/pause` + `/resume`；触达低配额强收尾线时严禁拉起新会话，一律改走 `/handoff` 安全停机。
- 与 Antigravity v2.39+ 官方「会话分叉（Conversation Forking）」的定位区分：官方分叉保留分叉点前的完整上下文前缀，适合对话中途分叉探索不同分支方案；`/relay` 面向长跑工程跨阶段换棒，会新建零历史前缀的干净会话并仅携带固定宪章、施工蓝图与交接板，彻底消除上下文膨胀与连续被动压缩。

## 工程接班首屏

确认票据、候选与代际后，先查待修、待审和待验的证据。`blueprint-cli.mjs status` 显示当前批次、缺口、解锁条件及调度修订；不要仅按上一棒标题、阶段顺序或提交推断完工。复用核实且未变的证据，原始硬约束完整保留。

宿主原生规范、项目规则和用户指定全文照读。按批准的 `readingPlan` 查当前阶段与切片章节，不在派工前通读所有历史材料或代成员扫描全部源码。没有索引、版本不一致或内容不充分时回查原文。按实时预算先查 `schedule.reading.selected`，其余索引按需展开，`maxLines` 仅为源码分页建议，不能把部分读取报作全文。必读本身超过容量时报告冲突和断点，不绕过上限、不重复创建相同工作集。接班后按本棒水位和剩余额度重算可补名额，不照搬上一棒并发数。

## 定位天工接力 CLI

先按以下优先级定位已安装的确定性执行器 `relay-cli.mjs`：
1. `%PLUGIN_ROOT%/dist/relay-cli.mjs`（若环境变量已设置）；
2. `~/.gemini/config/plugins/tiangong/dist/relay-cli.mjs`（Windows 下对应 `%USERPROFILE%/.gemini/config/plugins/tiangong/dist/relay-cli.mjs`）。

后续命令以 `<RELAY_CLI>` 代指该绝对路径（Windows 命令行传路径一律用正斜杠）。各子命令默认输出含 `exitCode` / `outcome` 的 JSON，可加 `--text` / `--compact` 输出置顶免截断告警与单行 `tg-done` 状态尾行；统一退出码：`0` 成功、`1` 运行/通信错误、`2` 用法错误、`3` 阶段已完成且建议换棒、`4` 前置安全门拦截需人工处理或改走 `/handoff`（**严禁原样盲目重试**）。

## 步骤 1：开局初始化接力计划（多阶段蓝图会自动完成；手工场景第 1 棒执行一次）

1. 确认项目内已落盘固定**宪章/总规程文档**（包含不可妥协的红线、验收标准、硬停止条件，避免新会话依赖口述摘要丢失规矩）。
2. 若未通过 `blueprint-cli init` 自动联动创建，执行初始化命令写入 `.tiangong/relay-state.json` 并自动绑定当前会话：

```powershell
node "<RELAY_CLI>" init --workspace "<项目绝对路径>" --title "<项目简称>" --stages "P1:底座准入,P2:核心链路,P3:扩展优化" --charter "docs/总方案.md" --charter "docs/硬约束.md" --mode swarm
```

- 可选参数：`--board .tiangong/execution-board.md`、`--model <模型ID>`（省略则在换棒时自动继承当前主会话实际模型）、`--tag <标签>`、`--group <conversationGroupId>`、`--mode single`（非蜂群单会话接力）。

## 步骤 2：阶段推进与质量优先换棒判定

正常按项目与天工规程推进当前阶段；天工 `PreInvocation` / `PreToolUse` Hook 会自动静默监测客观水位（基于 512K 窗口与 510K 自动压缩线的质量优先默认配置，可在天工设置面板调整）：
- **预防换棒水位**：默认 `300K tokens`（距 510K 自动压缩留足 ~210K 安全余量，兼顾高精度与热缓存红利）；
- **末项质量保护**：仅剩最后 1 项且 `0` 压缩时，低于 `380K` 直接留在热缓存一鼓作气收官，高于 `380K` 仍换棒保终审质量；
- **被动压缩兜底**：默认 `1` 次（撞过 510K 强压即在当前阶段提交边界坚决换棒，杜绝套娃摘要）；
- **单会话业务 Worker 上限**：默认 `35` 个（覆盖正常 1–2 阶段完整审改闭环，防止超长会话蜂群失控膨胀）。

工程阶段只由 `blueprint-cli advance --stage land --status completed` 核验后推进，接力登记不能反向标记完成。以下命令仅用于无工程蓝图的普通接力：

```powershell
node "<RELAY_CLI>" complete-stage --workspace "<项目绝对路径>" --stage "<已完成阶段ID>" --summary "<一句话成果>"
```

- 若返回 `shouldRelay: false`（热缓存水位仍低、未压缩）且仍有下一阶段：**留在当前热缓存继续推进下一阶段**，不白花冷开局费；
- 若返回 `shouldRelay: true`（或收到换棒红线提醒 / `PreToolUse` 阻断老会话开下一阶段）：立刻进入步骤 3 执行换棒。

## 步骤 3：确定性拉起下一棒新会话

确认满足以下 4 项安全门：
1. 默认提交基线干净；未获提交授权且差异可核验时，使用 `--allow-dirty` 保存可恢复工作区，不得为换棒擅自提交或标记验收完成；
2. 全图无任何 `in_progress` 切片或未关闭的可写派工租约，全部业务工程师已收口退役（无并发写冲突；`monitor`/`narrator` 发 `[done]` 休眠）；
3. `.tiangong/execution-board.md`（与 `.tiangong/swarm-blueprint.json`，如有）已同步最新基线、已冻结契约与可恢复工作集；
4. 未触达低配额软冻结 / 强收尾线，未命中项目硬停止条件。

执行拉起命令：

```powershell
node "<RELAY_CLI>" handoff --workspace "<项目绝对路径>"
```

- 工程换棒先核验代际、批准版本、快照、在途写入与未决责任，复用唯一票据创建后继。`RUN_STATE_RUNNING` 只代表已启动。后继首轮由宿主确认身份；若仍为 `HANDOFF_PENDING`，在原后继会话执行 `node "<RELAY_CLI>" reconcile --workspace "<项目根>"` 对账，不用显式会话参数冒领。未确认前双方只读，确认后旧根只汇报接班结果，未决终审、返修、验收由后继负责。没有新成果时禁止连续空换棒。
- `LOW_QUOTA` 按 `/handoff` 安全停机。`CREATE_FAILED`、`HANDOFF_PENDING` 或超时不是未启动证明：先查原会话、阶段和登记，原参数再次调用只回查已投递的请求；不得重建计划、手动新开同一任务或强制重发。`HANDOFF_BINDING_INCOMPLETE` 表示已有新会话，须核对交接板和绑定，不得再创下一棒。只有明确确认新会话身份、项目及状态才按已交棒处理，空闲不是任务交付证据。

## 步骤 4：全工程收官或硬停止

全部阶段彻底验收完成后，或遇到项目硬停止需要终止接力链时，运行以下命令解除接力锁（放行 `Stop` 钩子）：

```powershell
node "<RELAY_CLI>" stop --workspace "<项目绝对路径>"
```

若属硬停止可附带 `--hard-stop --reason "<原因>"`。
