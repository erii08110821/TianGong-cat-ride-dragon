# 工程验收协议 v1（蓝图 v3）

## 什么算完成

绑定工程按文件快照、真实成员和命令回执验收。切片通过不表示完成跨片终审，提交不表示阶段落地，交接不表示验收通过。业务状态、验收缺口和生产授权分开汇报。普通单会话与只读调研不需要创建工程。

`acceptanceCriteria` 保留原始锚点，`acceptanceVersion: 1` 和 `requirements` 一并进入批准指纹。每个零基锚点至少一项；多份证据拆成多个编号，不能只填总通过数。一份报告可由多个要求按用例索引共用。`dependsOn` 可选，引用同阶段同范围要求编号；跨阶段依赖仍走依赖图。没有额外文字锚点时仍执行切片机检、独立审查、阶段回归与终审门槛。不要为了省事删掉已有验收要求。

以下为已有 P1/S1 工程的顶层字段示例，不是完整蓝图：

```json
{
  "version": 3,
  "kind": "engineering",
  "orchestration": "swarm",
  "acceptanceVersion": 1,
  "acceptanceCriteria": ["读取业务对象与写入内容一致"],
  "requirements": [{
    "id":"R1", "criterionIndex":0, "source":"验收规范 §1", "phaseId":"P1", "sliceId":"S1",
    "scope":"local", "kind":"test", "command":"node verify.mjs", "environment":"isolated",
    "reportPath":"reports/readback.json", "cases":[{"id":"T1", "assertions":["readback"]}], "requiresSignoff":false
  }]
}
```

## 隔离演示

在独立临时工作区将以下脚本保存为 `verify.mjs`，将 `reports/` 加入该隔离工程的忽略清单，避免报告本身改变候选。阶段审查检查点建立后，主规划用 `run_command` 显式指定工作区根目录的绝对 `Cwd`，执行 `node verify.mjs`。脚本只验证一份临时对象读回，不代表完整备份恢复。

```js
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const startedAt = Date.now();
mkdirSync('reports', { recursive: true });
const expected = { id: 'order-7', count: 2 };
writeFileSync('reports/object.json', JSON.stringify(expected));
const actual = JSON.parse(readFileSync('reports/object.json', 'utf8'));
const status = actual.id === expected.id && actual.count === expected.count ? 'passed' : 'failed';
const bytes = Buffer.from(JSON.stringify({ version: 1, scope: 'local', kind: 'test', environment: 'isolated', startedAt, completedAt: Date.now(), cases: [{ id: 'T1', status, assertions: [{ id: 'readback', status }] }] }));
writeFileSync('reports/readback.json', bytes);
console.log('TG-ACCEPTANCE-V1 ' + createHash('sha256').update(bytes).digest('hex'));
if (status !== 'passed') process.exitCode = 1;
```

阶段 `verify`、`land` 以及最终交付都核对本地范围。在项目工作区运行以下命令可单独查询；`<入口>` 指插件目录的 `dist/blueprint-cli.mjs`。返回阶段候选摘要、逐项缺口及可用的报告摘要。查询不会启动项目测试，不会推进阶段。

```powershell
node "<入口>" check-acceptance --phase P1 --scope local
```

## 采信边界

- 项目测试负责业务语义，天工核对批准入口、宿主命令、候选窗口、工作区、环境、时序、原始字节 SHA-256、用例和断言。报告必须由可信的项目验证程序产生；哈希只能证明内容一致，不能判断程序是否诚实。最近一次失败、缺回执或跳过不能借旧成功放行。
- 报告用 UTF-8 JSON，单份不超过 1 MiB，每次合计 16 MiB，路径为工作区内普通相对文件，禁链接。摘要在命令输出中独占一行，只出现一次。起止为 Unix 毫秒，须在宿主回执区间内（结束秒被截断时允许该秒内误差）。原始日志、凭据、截图、真实客户信息不进入蓝图和发布包。
- 原始状态 `passed/failed/skipped/missing_sample/blocked/not_run/not_applicable`。用例可带 `disposition: "missing_sample"` 或 `"blocked"`，不可覆盖原始失败。结果中 `rawStatus/status/disposition/evidence` 分别表示原始结论、核验结论、处置、报告引用及用例索引。缺样本、未核实、待签认均不可标通过。
- `kind: interaction` 报告另含 `interaction: {role,entry,action,request}` 标识；视觉复核仍独立进行。`kind: recovery` 报告另含 `recovery: {sourceId,targetId,backupId,watermark}`，源目标必须不同，要求内断言须覆盖 `restore/readback/reconcile/switch/failback`。单表重放和预检不能代替完整恢复。
- `requiresSignoff: true` 时，用户在当前工程根会话中单独发送 `验收签认 R1 <候选摘要> <报告摘要>`。摘要均为完整小写 SHA-256；签认须晚于对应命令，必须是独立的宿主用户输入，模型转述、引文和项目报告不算。该机制确认的是宿主用户意愿，不是企业实名电子签章。
- `scope: production` 要求与报告同填脱敏 `target`；用 `--scope production` 单独核对。仅在另外获准执行的前提下，用户在根会话单独发送 `生产验收授权 <要求编号> <候选摘要> <目标标识> <窗口开始ISO时间> <窗口结束ISO时间>`，时间包含时区。授权须先于执行且覆盖执行区间。天工只核对验收记录，不代替生产审批，不触发生产命令。本地通过不代表生产授权。

## 接班、主动调度与受控拆分

工程的 `charterFiles` 是资料目录。可在初始化时补充 `readingPlan`，一起进入批准指纹：

```json
{"charterFiles":["总纲.md","设计.md"],"readingPlan":[{"file":"总纲.md","required":true},{"file":"设计.md","targets":["P2","S3"],"section":"§4"}]}
```

全文项不设章节或目标，按需项引用已有阶段或切片。宿主规范、项目规则与用户指定全文始终优先。首屏由审批版本、工作集、待修待审和阶段证据生成；只列重点，原始验收锚点不裁。主规划按当前目标核实断点、接口和证据，未变部分可复用，索引不全或版本变化回查原文。开局同范围重复读取或达到预防水位时可收到一次提示，不拦截正常分页。必读无法容纳时明确报告冲突，不循环空交接。

`status` 的 `schedule.ready` 仅表示逐个就绪；`batch` 是按依赖优先级、写写/读写、负责人和独占资源筛出的同批编号，最多推荐六路，不代表授权或保证全局最优。`deferred` 给出同批暂缓原因；`blocked` 列真实前置和解锁条件。主会话按新事实补位，宿主仍在实际派工时原子核实。`suggestions` 包括仅受阶段落地约束的准备工作（`phase_wall`）和单片内部可独立验证的写点子集（`slice_split`）。后者优先寻找验收命令明确引用的部分写点，再核对输入或契约与路径的对应关系；仅凭路径不能证明独立性。`revision` 仅为修订草案，`needs` 标明待补的批准指纹或验证命令，不自动改图。

修订示例：B 原写点含下列模板和其他合流文件，设计输入已独立确认。用当前 `approvalHash` 替换 base，在工程根执行 `revise --dry-run --file <修订文件>`。仅预演不写入。展示全部差异，用户在当前工程根会话单独发送“批准调度修订 完整摘要”后，使用同一份文件去掉 `--dry-run`。过期、异根、改动后的摘要均不可复用。

```json
{"base":"当前批准指纹","reason":"模板只依赖已冻结的设计输入","changes":[{"sliceId":"B","split":{"id":"Prep","owner":"worker-prep","title":"部署准备","inputs":["spec/deploy.md"],"writeScopes":["deploy/template.yml"],"requires":[],"dependsOn":[],"verifyCmd":"node check-template.mjs"}}]}
```

变更项可用 `requires`、`dependsOn` 显式替换目标依赖，未声明的切片依赖不变。阶段级 landed 若从目标移除，原约束转到其他非冻结切片；阶段已有施工记录时不能下沉。拆分不扩写权，保留独占资源，原片自动等待新片并负责合流；不更改验收要求。修订理由、目标与前后指纹随蓝图移交。

`schedule.report` 为当前蓝图记录的证据摘要，执行板、面板和主会话复用同一判定。已交回包含待复核，不是验收通过；交付前须重验当前候选。生产授权仍单列。`schedule.metrics` 与面板只读工程采样：首派上下文、明确用户纠偏按本棒计；无进展棒数比较已确认交接的工作集；可并行等待按连续观察到同组可并派任务的短采样区间计一次，不乘并发数，暂停、长间隔和不可派任务不计；重复审查按同一候选新增的审查人集合计。缺证显示暂无数据，不作为通过条件或成本承诺。

## 自适应调度、恢复和工程经验

- **自动定档**：新 v3 工程的切片省略 `tier` 或填 `auto` 时，初始化在批准前确定实际 L1/L2，写入档位、原因及批准指纹。生产或恢复验收、共享契约冻结、多前置合流、跨范围共享操作等优先 L1。常规片默认 L2；同类历史至少 5 个已验收样本、覆盖 2 个工程，且 L2 有至少 3 片、来自 2 个工程、返修占比至少一半时可升 L1；已有足够 L1 样本而返修不更低时不据此升级。显式档位、既有批准、独立审查和实际派工时的模型校验不被历史覆盖。这里的升档规则不是付费模型对照实验的结论。
- **动态并发**：`status` 的 `schedule.policy` 给出可补名额、原因、上下文预算与本批档位。默认每批最多建议 6 路；5 小时或周窗口距冻结线剩余不超过 10、5、2 个百分点时分别收紧到 4、2、1 路，到线服从原额度保护。只使用新鲜额度，个人密钥不套用订阅限额。距换棒线剩余不超过 25% 或 10% 时分别收至 3 或 1 路。到达预防水位后若恰有一路在途且同阶段仅剩一个就绪片，在额度和原有接力门禁允许时只给该片留一个补位，不开其他阶段。最近三次有效交回中位耗时比前三次至少翻倍且增加至少一分钟、或过半（含一半）就绪任务有充足的高返修历史，最多 3 路。取最紧限制并扣除在途，收紧时派工在锁内复算，超量整批不预占；原只读审查与授权返修仍按各自门禁。相同依赖优先级可参考已确认耗时，先开长线。
- **上下文**：常规、受限、紧张、到达水位四档的可选索引最多为 8/4/2/1 条，合计最多 960/480/240/160 个字符，宿主与用户必读不受限。`schedule.reading` 返回必读、优先索引和暂缓数量。非必读源码先读 160 或 80 行是建议，不拦截 `read_file`，不篡改工具回执。主规划按缺口展开，成员收到本片与本阶段相关的章节定位，不能仅凭截断内容完成审查。
- **增量复核**：`status` 的 `schedule.review.items` 给出 `required`、`dependencies`、`reusable` 和复用依据。仅从已完整验收的原候选向第一次局部返修复用，检查作者隔离、旧独立成员实际读回、文件内容、输入、契约、环境和上下游快照。新成员必须按当前版本独立复核，双审仍需双审；原证明不完整、删除文件、依赖变化、二次返修、大波次或终审均回到完整路径。合流、实机与生产门槛不变。
- **异常恢复**：仅在已绑定当前根、非暂停及非交接状态自动核实。匹配请求号、姓名、唯一直属会话、项目和代际后，在锁内核对租约，每轮最多补一次 `confirmed`；不释放占用、不重派。连续三次同参失败、明确宿主报错、成员退役或重名冲突、相同外部阻塞持续观察 15 分钟会给出恢复动作；单纯静默或后台等待不是卡死。缺证时保留原状，独立任务继续。`status` 和面板只读，不代替自动核实。
- **反馈**：工程验收、失效、返修、放弃等事件刷新本工作区的结构化记录，按工程与切片去重，最多保留 90 天内最近 256 条。仅本地验收凭据和实际模型记录参与质量归因，未确认的耗时不补值。物理工作树隔离，验收工作区排除，旧安装缺排除名单时先等待离线采集。尊重学习开关，长期建议须经项目私有待审箱复核；不把路径、原始命令、对话或成员姓名带入学习记录。`schedule.experience` 提供达到样本门槛的摘要，实际收益仍需真实工程观测。

## 旧工程与交接

先在原根会话执行 `migrate --dry-run` 查看差异。映射文件提供 `orchestration` 与 `requirements`，对应旧图原始锚点；旧验收命令如只有 `git status`，通过 `sliceCommands`（按切片编号）或 `regressionCommands`（按阶段编号）提供替换命令，变更后须重验，不能另填实施进度。使用 `migrate --dry-run --file <映射文件>` 复核，再去掉 `--dry-run` 执行，确认后 `approve`。旧图备份存放在本机插件数据目录的 `blueprint-backups/`，无需提交。历史已结束工程仅可预演；未知格式、错根或存在在途写入时不得覆盖原文件。无法还原原始作者、候选或回执的历史项保留为待核实，不凭手填状态放行。

交接须保存可恢复成果并排空写入。后继会话启动不代表已接管；后继通过 `PreInvocation` 或在该宿主会话运行 `relay-cli.mjs reconcile` 确认。未决时不要新开第二棒。已交出的旧会话不能再次调度，交接后迟到的写入须由当前根核对。阶段终审尚未结束时，应移交待办，不要先登记落地。
