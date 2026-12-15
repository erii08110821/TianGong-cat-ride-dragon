import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORRECTION_CATEGORIES, DEGRADE_REASONS, classifyDegradeReason, classifyDegradeText,
  classifyUserFeedback, correctionLabel, degradeReasonLabel
} from '../src/core/evolution-feedback.mjs';
import { detectCorrections, cleanUserInputText } from '../src/core/memory-intent.mjs';

test('收尾降级说明、受阻状态和结构化原因沿用同一套分类', () => {
  const cases = [
    ['**降级验证与高危风险说明**\n无法连接测试数据库，本次只跑了单元测试。', 'missing_database'],
    ['结论：PARTIAL，现场设备未接入。', 'missing_device'],
    ['未通过真实入口做端到端验证，改用内存替身。', 'missing_entry'],
    ['为保护已有会话的缓存，未实机测试运行中的插件。', 'cache_protection'],
    ['BLOCKED — 缺少访问令牌，无法验证线上接口。', 'credentials'],
    ['状态：\u0060BLOCKED\u0060\n外部站点返回 503。', 'site_unavailable'],
    ['**PARTIAL**，还剩两处接口适配。', 'unknown'],
    ['验证降级，缺少所需依赖。', 'unknown'],
    ['进度\n- BLOCKED', 'unknown']
  ];
  for (const [text, expected] of cases) {
    assert.equal(classifyDegradeText(text), expected, text);
    assert.equal(classifyDegradeReason(text), expected, text);
    assert.equal(classifyDegradeText(text, { isClosing: false }), '', text);
  }
  assert.equal(classifyDegradeReason(''), 'unknown');
  assert.equal(classifyDegradeReason('只检查了几份文件'), 'unknown');
  assert.equal(classifyDegradeReason('已检查数据库结构。因缺少真机，无法完成联调。'), 'missing_device');
  assert.equal(classifyDegradeReason('缺少真实入口 [已脱敏:口令]'), 'missing_entry');
  assert.equal(classifyDegradeReason('缺少测试库 [已脱敏:令牌]'), 'missing_database');
});

test('已受阻保留待选方案，排除对状态码、仿真阻塞和处置规范的说明', () => {
  const positives = [
    ['当前状态：BLOCKED，沙箱不允许上传，请选择手动添加或稍后重试。', 'missing_entry'],
    ['**PARTIAL**：写入数据库失败，已回滚。', 'missing_database'],
    ['> **BLOCKED**：缺少可用设备。', 'missing_device'],
    ['结果已回传，已向上游报告具体阻塞原因。', 'unknown'],
    ['Reported unresolved blockers to the coordinator.', 'unknown'],
    ['已停在服务条款确认页。\n请手动确认后继续。', 'site_unavailable'],
    ['本次尚未向真实后端发送写请求，验证降级。', 'missing_entry'],
    ['### 降级验证与高危风险说明\n访问外部站点受限，验证未完成。', 'site_unavailable']
  ];
  for (const [text, expected] of positives) assert.equal(classifyDegradeText(text), expected, text);
  for (const text of [
    '清单中补充了阻塞标签（BLOCKED 或 PARTIAL）。',
    '仿真中其他车道阻塞导致的任务等待计入总时长。', '计数器记录阻塞等待占比。',
    '如果停在授权页，请勾选条款。', '状态枚举可选 PARTIAL 和 BLOCKED。',
    '规范写明环境受限无法实机时，需先如实报告。', 'No BLOCKED or PARTIAL work.',
    '没有未完成项。此前 BLOCKED 的内容现已恢复。'
  ]) assert.equal(classifyDegradeText(text), '', text);
});

test('排除状态示例、引用、否定、计划、模型降档与已解除的阻塞', () => {
  for (const text of [
    '', '全量通过，无降级验证。', '本次不存在降级验证与高危风险说明所述问题。',
    '降级验证与高危风险说明：无。', '按规则要求，失败时须标成 PARTIAL 或 BLOCKED。',
    '例如：BLOCKED，无法连接外部站点。', '示例代码\n\u0060\u0060\u0060\nBLOCKED\n\u0060\u0060\u0060\n测试已通过。',
    '已修正解析 partial 文件名的问题', '数据库、凭据和外设都已验证通过。', '增加了一套 Mock 数据用于回归。',
    '模型自动降级到轻量档。', '之前处于 BLOCKED，现已解除阻塞并完成实测。',
    '没有 PARTIAL 或 BLOCKED 项。', '只要没有真机就要披露降级验证风险。', '> 降级验证与高危风险说明\n以上为文档摘录。',
    '风险控制中增加了降级验证逻辑。', '已完整验证，未使用 Mock 或模拟数据。'
  ]) assert.equal(classifyDegradeText(text), '', text);
  assert.equal(classifyDegradeText('没有 BLOCKED 项。\n但未走真实入口，仅执行了离线检查。'), 'missing_entry');
});

test('肯定未写死、否决回退不算纠正，同一追问的其他纠正仍保留', () => {
  assert.deepEqual(detectCorrections('确认过了，界面没有写死配色。'), []);
  assert.deepEqual(detectCorrections('本轮无需回滚，照常继续。'), []);
  assert.deepEqual(detectCorrections('本轮不用回滚，但是路径仍然写死了。'), ['hardcoded']);
  assert.ok(detectCorrections('不要把阈值写死。').includes('hardcoded'));
  assert.ok(detectCorrections('参数没有写死，但是端口又硬编码了。').includes('hardcoded'));
});

test('区分收尾时已经解决的阻碍、否认替代测试和正在受限的验证', () => {
  assert.equal(classifyDegradeText('先前为 BLOCKED，目前已经解决。'), '');
  assert.equal(classifyDegradeText('本次未使用模拟数据进行校验，全部通过硬件联测。'), '');
  assert.equal(classifyDegradeText('这次没有采用模拟数据进行测试，已经完成了真机测试。'), '');
  assert.equal(classifyDegradeText('未用模拟数据测试，但是缺少测试库，本轮只能检查代码。'), 'missing_database');
  assert.equal(classifyDegradeText('没有测试数据库，本轮只能检查代码，无法完成联调。'), 'missing_database');
  assert.equal(classifyDegradeText('已有测试库，只能检查代码风格的说法不成立。'), '');
  assert.equal(classifyDegradeText('之前 BLOCKED，现已解决。但仍未走真实入口。'), 'missing_entry');
  assert.equal(classifyDegradeText('之前 BLOCKED，目前已解决，但还有一项未走真实入口。'), 'missing_entry');
});

test('兼容九类纠正、长内容和空值，单标签入口与多标签第一项一致', () => {
  assert.equal(CORRECTION_CATEGORIES.length, 9);
  assert.equal(DEGRADE_REASONS.length, 7);
  assert.equal(correctionLabel('still_wrong'), '反复没改对');
  assert.equal(degradeReasonLabel('missing_device'), '缺设备');
  assert.equal(classifyUserFeedback(null), '');
  assert.equal(classifyUserFeedback('你理解反了', { isFollowUp: false }), '');
  assert.equal(classifyDegradeText(null), '');
  const multi = '没验证为什么不说？你先回答我的问题。';
  assert.equal(classifyUserFeedback(multi), detectCorrections(multi)[0]);
  assert.ok(detectCorrections(multi).includes('degrade_undisclosed'));
  const long = '<ADDITIONAL_METADATA>'.repeat(20_000);
  assert.equal(cleanUserInputText('用户正文' + long), '用户正文');
  assert.equal(classifyDegradeText('缓存和数据库 '.repeat(30_000) + '\nBLOCKED，等待排期。'), 'unknown');
  assert.equal(classifyDegradeText(' '.repeat(100_000) + '完成'), '');
});

test('可选证据回调从长收尾里定点取原句，异常和非收尾不会改变识别', () => {
  const expected = '本次未走真实入口，只有离线结果。';
  const text = '构建与编译通过。\r\n' + '前文。'.repeat(180) + expected;
  const seen = [];
  const onMatch = (section) => seen.push(section);
  assert.equal(classifyDegradeText(text, { isClosing: false, onMatch }), '');
  assert.equal(classifyDegradeText(text, { onMatch }), 'missing_entry');
  assert.deepEqual(seen, [expected]);
  assert.equal(classifyDegradeText(text, { onMatch() { throw new Error('展示受阻'); } }), 'missing_entry');
});

test('交付后的具体指正保留，正常询问、模板、假设和已解决的问题不记纠正', () => {
  for (const [text, expected] of [
    ['仅凭编译通过并不能说明结果正确。', 'verification_doubt'],
    ['你又犯了同样的错误。', 'still_wrong'],
    ['刚才提到的问题都还在。', 'still_wrong'],
    ['校验结果有问题，请排查。', 'still_wrong'],
    ['上一版的安排我还是很不满意。', 'misunderstood'],
    ['之前的思路不太周全。', 'misunderstood'],
    ['这几项都不合理，关键是主次颠倒了。', 'misunderstood'],
    ['你又有先入为主的偏见。', 'misunderstood'],
    ['切换后过渡效果不见了。', 'ui_regression'],
    ['界面上的图标变得模糊了。', 'ui_regression'],
    ['滚动时特别卡顿。', 'ui_regression']
  ]) {
    assert.ok(detectCorrections(text, { isFollowUp: true }).includes(expected), text);
    assert.deepEqual(detectCorrections(text, { isFollowUp: false }), [], text);
  }
  for (const text of [
    '请核对是否应该先撤回？', '模板示例：物体挡住了探头。', '避免字体变得模糊了。',
    '如果动画消失了就切换到备用效果。', '之前的问题都有了答案。', '文字不模糊了。',
    '有累计汇总吗？', '请先到浏览器验证一下。'
  ]) assert.deepEqual(detectCorrections(text), [], text);
  assert.deepEqual(detectCorrections('是不是要回滚？但你还没给结果。'), ['missing_conclusion', 'still_wrong']);
});

test('收尾中途披露未验事实，排除复盘他人、验证无异常及否定用法', () => {
  const text = '基础检查通过。'.repeat(100) + '\n仅审查了入口，尚未在配置完整的真机环境中实测。';
  let evidence = '';
  assert.equal(classifyDegradeText(text, { onMatch: s => { evidence = s; } }), 'missing_device');
  assert.match(evidence, /尚未在/);
  for (const report of [
    '本地通过，未在其他系统实机验证。', '未验证项：外接显示，留待发布前真机测试。',
    '还有一个目前无法确认的核验项。'
  ]) assert.ok(classifyDegradeText(report), report);
  for (const report of [
    '漏检案例：上轮只查代码，未在浏览器实机验证。', '未在远程真机测试中发现异常。',
    '现已没有任何还无法排除的校验点。', '未验证边界：无。', '计划下周在实机测试。'
  ]) assert.equal(classifyDegradeText(report), '', report);
});
