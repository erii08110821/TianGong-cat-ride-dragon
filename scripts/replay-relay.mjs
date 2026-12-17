// 七棒接班首屏的离线小样。只消费脱敏夹具，不读取宿主、不发放写权，不代替蓝图调度器。
import { formatRecovery, formatReadingIndex } from '../src/core/engineering-brief.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function loadReplay() {
  return JSON.parse(readFileSync(new URL('../test/fixtures/relay-seven-hops.json', import.meta.url), 'utf8'));
}

// 同秒无法推断先后；上一棒交接后的消息不回填。各棒观测量仅用于对照。
export function openingAt({ hops, events, guide }, hop) {
  const input = hops.find(row => row.input.hop === hop)?.input;
  if (!input) throw new RangeError('请指定 1 至 7 之间的棒次');
  const previous = hops.find(row => row.input.hop === hop - 1)?.input;
  const known = previous ? events.filter(e => e.hop === previous.hop && e.at >= previous.at && e.at < input.at)
    .sort((a, b) => a.at - b.at) : [];
  const last = kinds => known.findLast(e => kinds.includes(e.kind));
  const hold = last(['hold', 'authorizeHandoff'])?.kind === 'hold' || last(['pause', 'resume'])?.kind === 'pause';
  const pending = last(['handoffNotes'])?.pending;
  const lines = [
    `第 ${hop} 棒 · ${input.phase} · 基线 ${input.base} ｜ 历史记录，未核验`,
    '先只读核对工程、分支、候选与接管回执。接管未确认或用户暂停时不得派工；旧图须先迁移核证。',
  ];
  if (hold) lines.push('暂停中：保留断点，等待用户明确恢复。');
  if (last(['finalDenied'])) lines.push(`优先核对 ${previous.phase}：旧表记为完成，但独立终审派单被拒。查同版本终审回执，缺证再补审；未核实前不得落地或解锁硬依赖。`);
  if (last(['freezeDenied']) && previous.base === input.base) lines.push('同一基线的冻结派单曾被拒：先查水位和既有成果，不重复通读，不连续空换棒。');
  const outstanding = pending ? [...pending] : [];
  if (!input.graph) {
    lines.push('未附依赖图快照：核对共享基线与冻结责任；就绪、在途和资源占用均未知。先定本次要核实的接口，不预读整套业务源码。');
    lines.push(`规划建议（非授权）：${guide.proposal}`);
  }
  if (input.freezePending) lines.push(`先核对 ${input.phase} 共享基线冻结，未冻结不得开始依赖它的施工。`);
  if (input.review.length) lines.push(`待独立复核：${input.review.join('、')}。逐项复用有效证据，仅补缺口。`);
  if (input.ready.length) lines.push(`历史就绪候选：${input.ready.join('、')}。接管后重算依赖、写范围与资源，不能据此直接开工。`);
  if (input.blocked) lines.push(`阻塞 ${input.blocked} 项，前置核实或资源释放后重算。`);
  lines.push(`硬约束：保留全部 ${input.anchors} 条验收原文；仅限指定分支，不跨侧、不合主线、不操作生产。`,
    ...formatReadingIndex([guide.mandatory], [guide.index[input.phase], '05 §3 断点、§2 依赖']));
  return formatRecovery({ outstanding, frozenContracts: [] }, lines, []).join('\n');
}

export function compare(sample) {
  return sample.hops.map(({ input, observation }) => {
    const opening = openingAt(sample, input.hop);
    const reads = Object.values(observation.reads);
    return { hop: input.hop, opening, old: input.oldChars,
      projected: input.oldChars - input.replacedChars + opening.length + 2,
      request: observation.firstRequest, added: observation.added,
      readChars: reads.reduce((sum, [, chars]) => sum + chars, 0) };
  });
}

export function renderSample(sample) {
  const rows = compare(sample);
  const lines = ['# 接班首屏小样 · 七棒离线回放', '',
    '离线回放使用正式首屏的待办与阅读索引格式，历史缺失的状态不补造。先看第 4 棒：旧提示将前序阶段列为完成，但上一棒终审派单被拒。再看第 7 棒：交接说明只点名一项复核，旧图仍列出四项，不能互相覆盖。', '',
    '下列是首屏新增或替换的文字。原始验收要求、仓库定位和操作纪律不在小样中展示，按保留原文计算。基线以首次出现顺序匿名编号。', ''];
  for (const hop of [4, 7, 1, 2, 3, 5, 6]) {
    const row = rows.find(r => r.hop === hop);
    lines.push(`## 第 ${hop} 棒`, '', ...row.opening.split('\n').map(l => `- ${l}`), '');
  }
  lines.push('## 历史记录与同口径替换估算', '',
    '| 棒 | 原提示字符 | 替换后估算 | 首次派工请求步 | 首次新增回执步 | 历史读取回执字符 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) lines.push(`| ${r.hop} | ${r.old} | ${r.projected} | ${r.request} | ${r.added ?? '无'} | ${r.readChars} |`);
  const first = sample.hops[0].observation;
  const special = ['01', '02', '03', '04'].reduce((n, key) => n + first.reads[key][1], 0);
  const count = kind => sample.events.filter(e => e.kind === kind).length;
  const result = kind => { const e = sample.events.find(x => x.kind === kind); return `${e.passed}/${e.total} 通过、${e.failed} 失败`; };
  lines.push('', `- 首棒首次派工被拒，水位约 ${first.waterK}K。读取回执中，源码 ${first.reads.source[1]} 字符，01–04 专项资料 ${special} 字符。按需读取不等于这些内容全部可省。`,
    `- 历史上后继创建后旧根又收到 ${count('postSpawnReview')} 次审改提醒；用户有 ${count('parallelQuestion')} 次明确追问跨阶段并行。没有接管回执，不能把创建视为接管。`,
    `- 末棒原始 TRX：新套件 ${result('suiteResult')}；旧栈 ${result('legacyResult')}。成员报告缺样本，不改写失败；另有非栈自报跳过 ${sample.events.find(e => e.kind === 'reported30').nonStackReportedSkipped} 项。以上不得倒填到接班首屏。`,
    '', '## 复现与边界', '',
    '- 运行 `node scripts/replay-relay.mjs` 输出完整对照；追加棒次（如 `4`）只看该棒首屏。只读 `test/fixtures/relay-seven-hops.json`。',
    '- 输入取自各棒首条交接消息，补充上一棒在该秒之前的事件。时间为相对首棒创建的毫秒，宿主消息精度为秒。guide 是人工核对七个基线后给小样的阅读索引，不是自动生成的调度结论。',
    '- 旧提示取历史正文，并非当前开发版。估算用首屏和两个换行替代旧工作集、开局必读段及末句，“已完成阶段”同长标为“旧表已标记”，其他部分按原长保留。字符按 UTF-16 码元计，不是模型 token。',
    '- 开局拆分建议为人工设计的小样文案，不是历史派工或自动分析结果。第 1、2 棒同一基线不等于同一工作集。第 4 棒只知道 P3 派单被拒，不知道后续终审结果。',
    '- 读取量为首个非监控、非旁白成员新增回执前的 read_file 返回正文（含宿主包装）；没有回执时截到首次请求前。reads 每项为 [调用次数, 返回字符数]。不含搜索、其他工具或模型推理。',
    '- 没有完整历史蓝图、候选文件和子成员证据快照；无法重判当时的写权、真实并行度和验收通过率。此处验证信息取舍，不预测真实派工成本，也不执行交接。', '');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sample = loadReplay();
  process.stdout.write(process.argv[2] ? openingAt(sample, Number(process.argv[2])) + '\n' : renderSample(sample));
}
