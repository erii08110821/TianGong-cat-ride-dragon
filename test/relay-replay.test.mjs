import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, loadReplay, openingAt, renderSample } from '../scripts/replay-relay.mjs';

test('七棒对照：首派以宿主新增回执为准，保留历史字符基线及全部候选', () => {
  const sample = loadReplay();
  const rows = compare(sample);
  assert.deepEqual(rows.map(r => r.old), [2610, 2610, 3262, 4157, 4304, 4114, 4025]);
  assert.deepEqual(rows.map(r => r.added), [null, 20, 22, 31, 36, 36, 27]);
  assert.deepEqual(rows.map(r => r.readChars), [650806, 98100, 103555, 159195, 173513, 187616, 127685]);
  for (const [i, row] of rows.entries()) {
    const { input } = sample.hops[i];
    assert.equal(row.hop, i + 1);
    assert.ok(row.projected < row.old && row.projected > row.old - input.replacedChars);
    for (const id of [...input.ready, ...input.review]) assert.ok(row.opening.includes(id));
    assert.match(row.opening, /全部 6 条验收原文/);
    assert.match(row.opening, /完整读开工指令/);
    assert.match(row.opening, /接管未确认或用户暂停时不得派工/);
    assert.match(row.opening, /按任务查：\d+/);
    assert.doesNotMatch(row.opening, /读完上述必读文档后直接推进|undefined/);
  }
});

test('每个开局断点只消费严格早于当时的事件，不依赖之后的回执和统计', () => {
  const sample = loadReplay();
  for (const { input } of sample.hops) {
    const prefix = { guide: sample.guide, hops: sample.hops.filter(row => row.input.at <= input.at).map(row => ({ input: row.input })),
      events: sample.events.filter(e => e.at < input.at) };
    const expected = openingAt(sample, input.hop);
    assert.equal(openingAt(prefix, input.hop), expected);
    for (const offset of [0, 1]) prefix.events.push({ hop: input.hop - 1, at: input.at + offset, kind: 'hold' });
    assert.equal(openingAt(prefix, input.hop), expected);
    assert.doesNotMatch(expected, /30\/30|5\/6|缺样本|旧根又收到/);
  }
  assert.throws(() => openingAt(sample, 8), RangeError);
});

test('首棒不预知拒绝；同一基线重试、阶段冻结、前序终审和合流分别传递', () => {
  const s = loadReplay();
  assert.doesNotMatch(openingAt(s, 1), /派单曾被拒|307K/);
  assert.match(openingAt(s, 1), /规划建议（非授权）.*未获批不改依赖/);
  assert.match(openingAt(s, 2), /同一基线.*冻结派单曾被拒/);
  assert.match(openingAt(s, 3), /P3 共享基线冻结/);
  assert.match(openingAt(s, 4), /P3.*终审派单被拒.*未核实前不得落地/);
  assert.match(openingAt(s, 5), /待独立复核：P6-W1-G02A/);
  assert.doesNotMatch(openingAt(s, 6), /末项独立复核/);
  assert.match(openingAt(s, 7), /F03 末项独立复核、路由接线、P5 实机视觉验收、P6 全栈终验/);
  assert.equal(s.events.filter(e => e.kind === 'postSpawnReview').length, 5);
  s.events = s.events.filter(e => !['finalDenied', 'handoffNotes'].includes(e.kind));
  assert.doesNotMatch(openingAt(s, 4), /终审派单被拒/);
  assert.doesNotMatch(openingAt(s, 7), /路由接线/);
});

test('截去人工恢复或交棒授权后不提示直接派工；正式交棒不代替解除暂停', () => {
  for (const hop of [3, 4]) {
    const s = loadReplay();
    assert.doesNotMatch(openingAt(s, hop), /暂停中/);
    s.events = s.events.filter(e => e.kind !== 'authorizeHandoff');
    assert.match(openingAt(s, hop), /暂停中/);
  }
  const s = loadReplay();
  s.events = s.events.filter(e => e.kind !== 'resume');
  assert.match(openingAt(s, 3), /暂停中/);
});

test('末棒保留两份独立原始结果，不以缺样本或自报覆盖失败', () => {
  const s = loadReplay();
  const report = renderSample(s);
  assert.match(report, /新套件 30\/30 通过、0 失败；旧栈 5\/6 通过、1 失败/);
  assert.match(report, /非栈自报跳过 2 项/);
  assert.doesNotMatch(JSON.stringify(s), /[a-z]:[\\/]|[a-f\d]{8}-[a-f\d]{4}-|@|\.trx/i);
});
