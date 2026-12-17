import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  analyzeCurrentTurnDailyReview,
  countChangedLines,
  isGitCommitCommand
} from '../src/modules/quota-guard/daily-review-guard.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../src/core/ui-static-audit.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { getDailyReviewStatsPath, readDailyReviewStats } from '../src/core/daily-review-stats.mjs';
import { clearSilentMode, enableSilentMode } from '../src/modules/quota-guard/helpers.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { attachReviewMember } from './helpers/review-member-fixture.mjs';
import { initBlueprint } from '../src/core/blueprint.mjs';

for (const [label, options] of Object.entries({ '仅请求': null, '尚在途': { active: true }, '成员另有写入': { wrote: true },
  '只读无关文档': { path: 'README.md' }, '仅派出未回报': { noReply: true }, '成员父链不符': { foreign: true }, '真实读取与回报': {} })) {
  test('日常委托与完成分开核实：' + label, t => {
    const env = createDailyReviewEnv();
    t.after(env.cleanup);
    const id = 'review-gate';
    env.addConv(id);
    const review = makeSubagentEntry(3);
    const messages = options ? attachReviewMember(env, id, review, options) : [review];
    env.writeTranscript(id, [{ type: 'USER_INPUT', step_index: 1 }, makeEditEntry(2, 'src/e.mjs', 70), ...messages]);
    const result = dispatchHookEvent('PreToolUse', { conversationId: id, workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m test' } } }, env);
    const complete = label === '真实读取与回报';
    assert.equal(result.decision, complete ? 'allow' : 'deny');
    if (!complete) assert.match(result.reason, /先核对.*禁止重复派工/);
  });
}

// 脱敏重放：前端修补后再审，后端文件不变；中间的压缩摘要不是用户输入。
for (const stale of [false, true]) {
  test(`分批审查仅复用未重写文件：后端${stale ? '再次修改' : '保持不变'}`, t => {
    const env = createDailyReviewEnv();
    t.after(env.cleanup);
    const id = 'split-review';
    env.addConv(id);
    const api = 'src/OrderApi.cs';
    const view = 'src/OrderView.vue';
    const first = attachReviewMember(env, id, makeSubagentEntry(3), { path: api });
    const second = attachReviewMember(env, id, makeSubagentEntry(8), { path: view, offset: 20, id: 'view-review' });
    env.writeTranscript(id, [{ type: 'USER_INPUT', step_index: 0 }, makeEditEntry(1, api, 70), makeEditEntry(2, view),
      ...first, { type: 'CHECKPOINT', step_index: 5 }, ...(stale ? [makeEditEntry(6, api)] : []), makeEditEntry(7, view), ...second]);
    const result = dispatchHookEvent('Stop', { conversationId: id, terminationReason: 'NO_TOOL_CALL',
      workspacePaths: [env.workspaceRoot], lastUserInput: '#skip-verify' }, env);
    if (!stale) return assert.deepEqual(result, {});
    assert.equal(result.decision, 'continue');
    assert.match(result.reason, /OrderApi\.cs/);
    assert.doesNotMatch(result.reason, /OrderView\.vue/);
  });
}

test('同一轮收尾汇总两项缺口，分别记账，只提示一次完整回复', t => {
  const env = createDailyReviewEnv();
  t.after(env.cleanup);
  const conversationId = 'joint-stop';
  env.addConv(conversationId);
  const stop = () => dispatchHookEvent('Stop', { conversationId, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL' }, env);
  const edits = [{ type: 'USER_INPUT', step_index: 1 }, makeEditEntry(2, 'src/Api.mjs', 70)];
  env.writeTranscript(conversationId, edits);
  const hit = stop();
  assert.match(hit.reason, /日常代码审查门禁/);
  assert.match(hit.reason, /实机验证门禁/);
  assert.equal(hit.reason.match(/收尾回复完整性提醒/g).length, 1);
  for (const rule of ['stop_require_daily_review', 'stop_require_live_verification']) {
    assert.equal(readEvents({ dataDir: env.dataDir, rule }).length, 1);
  }
  env.writeTranscript(conversationId, [...edits, ...attachReviewMember(env, conversationId, makeSubagentEntry(3), { path: 'src/Api.mjs' })]);
  assert.deepEqual(stop(), {}, '不能等审查通过后再弹一次已提示的验证缺口');
  env.writeTranscript(conversationId, [...edits, makeEditEntry(6, 'src/Api.mjs')]);
  assert.match(stop().reason, /实机验证门禁/);
});

function createDailyReviewEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-daily-rev-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'docs'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'docs', 'review-checklist.md'), '# 项目审查清单\n- 检查竞态与跨脚本冲突\n', 'utf8');

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');

  function addConv(id, { agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
    sumDb
      .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentName, parentId, killed, status, '2026-12-09 12:00:00');
  }

  function writeTranscript(convId, entries) {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  }

  function setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() } = {}) {
    writeFileSync(quotaSamplesPath, JSON.stringify([
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 3_600_000,
        checkpoints: [{ atMs: now - 30_000, fraction: fiveHourPct / 100 }]
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 86_400_000,
        checkpoints: [{ atMs: now - 30_000, fraction: weeklyPct / 100 }]
      }
    ]), 'utf8');
  }

  function cleanup() {
    try { sumDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }

  return { root, workspaceRoot, dataDir, appDataDir, quotaSamplesPath, addConv, writeTranscript, setQuota, cleanup };
}

function makeEditEntry(stepIndex, filePath, lineCount = 5) {
  const replacement = Array.from({ length: lineCount }, (_, i) => `const v${i} = ${i};`).join('\n');
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [
      {
        name: 'edit_file',
        args: {
          Path: filePath,
          Target: 'const oldVal = 0;',
          Replacement: replacement
        }
      }
    ]
  };
}

function makeSubagentEntry(stepIndex, { typeName = 'research', role = 'Coupling & Boundary Reviewer', prompt = '请对着 git diff 与项目自检清单做正交对抗盲审，检查竞态、跨脚本冲突与空值边界' } = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [
      {
        name: 'invoke_subagent',
        args: {
          TypeName: typeName,
          Role: role,
          Prompt: prompt,
          Model: 'flash'
        }
      }
    ]
  };
}

test('isGitCommitCommand: 精准识别各类 git commit 并零误判常规命令与参数', () => {
  assert.equal(isGitCommitCommand('git commit -m "feat: add review guard"'), true);
  assert.equal(isGitCommitCommand('git -C d:/repo commit --amend --no-edit'), true);
  assert.equal(isGitCommitCommand('git -c user.name=bot commit -m "fix"'), true);
  assert.equal(isGitCommitCommand('git add -A && git commit -m "ship"'), true);
  assert.equal(isGitCommitCommand('npm run build; git commit -m "ok"'), true);
  assert.equal(isGitCommitCommand('pwsh -Command "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('cmd /c "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('bash -c "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('git commit -m "--dry-run"'), true);
  assert.equal(isGitCommitCommand('git commit -am "--dry-run"'), true);
  assert.equal(isGitCommitCommand('git commit -am "-h"'), true);
  assert.equal(isGitCommitCommand('git commit -am"--dry-run"'), true);

  assert.equal(isGitCommitCommand('npm test'), false);
  assert.equal(isGitCommitCommand('git status --short'), false);
  assert.equal(isGitCommitCommand('git diff HEAD~1'), false);
  assert.equal(isGitCommitCommand('git log --grep="commit" -n 5'), false);
  assert.equal(isGitCommitCommand('git commit --dry-run -m "preview"'), false);
  assert.equal(isGitCommitCommand('git commit -m"fix" --dry-run'), false);
  assert.equal(isGitCommitCommand('git commit -am"fix" --dry-run'), false);
  assert.equal(isGitCommitCommand('git commit --help'), false);
  assert.equal(isGitCommitCommand('git commit -ah'), false);
  assert.equal(isGitCommitCommand('git commit --short'), false);
  assert.equal(isGitCommitCommand('git commit --porcelain'), false);
  assert.equal(isGitCommitCommand('echo "git commit -m fake"'), false);
  assert.equal(isGitCommitCommand('Write-Output @" \ngit commit -m fake\n"@'), false);
});

test('analyzeCurrentTurnDailyReview: 双阈值、防探索子代理凑数、审后小修免循环与新增文件再审', () => {
  // 1) 小改动（2 个实质文件共 12 行）低于阈值 -> 不触发
  const small = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 6),
    makeEditEntry(3, '/repo/src/b.mjs', 6),
    makeEditEntry(4, '/repo/README.md', 80),
    makeEditEntry(5, '/repo/test/a.test.mjs', 120)
  ]);
  assert.equal(small.meetsThreshold, false);
  assert.equal(small.needsReview, false);

  // 2) 达到文件数阈值（3 个实质文件哪怕各 4 行） -> 触发
  const byFiles = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 4),
    makeEditEntry(3, '/repo/src/b.mjs', 4),
    makeEditEntry(4, '/repo/src/c.mjs', 4)
  ]);
  assert.equal(byFiles.meetsThreshold, true);
  assert.equal(byFiles.needsReview, true);
  assert.equal(byFiles.substantiveFileCount, 3);

  // 3) 单文件大改达到行数阈值（65 行） -> 触发
  const byLines = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/big.mjs', 65)
  ]);
  assert.equal(byLines.meetsThreshold, true);
  assert.equal(byLines.needsReview, true);

  // 4) 写入前派过审查子代理 + 写入后仅派探索/查文档/browser 子代理 -> 均不算有效审查，仍拦截
  const spoofed = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeSubagentEntry(2, { role: 'Pre-edit Reviewer', prompt: '先审一下既有代码看看结构有没有旧问题' }),
    makeEditEntry(3, '/repo/src/a.mjs', 25),
    makeEditEntry(4, '/repo/src/b.mjs', 25),
    makeEditEntry(5, '/repo/src/c.mjs', 25),
    makeSubagentEntry(6, { typeName: 'research', role: 'Codebase Researcher', prompt: 'Search where foo is defined and summarize the docs' }),
    makeSubagentEntry(7, { typeName: 'browser', role: 'UI Verifier', prompt: '打开浏览器审查一下页面渲染结果和控制台' })
  ]);
  assert.equal(spoofed.needsReview, true);
  assert.equal(spoofed.reasonCode, 'no_review_after_write');

  // 5) 写入后派有效独立审查子代理 -> 放行
  const reviewed = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5)
  ]);
  assert.equal(reviewed.needsReview, false);
  assert.equal(reviewed.reasonCode, 'reviewed');

  // 6) 审查后仅对已审文件做定向小修（10 行 < 60，未触及新实质文件） -> 免死循环直接放行
  const targetedFix = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5),
    makeEditEntry(6, '/repo/src/b.mjs', 10)
  ]);
  assert.equal(targetedFix.needsReview, false);
  assert.equal(targetedFix.reasonCode, 'targeted_fix_after_review');

  // 7) 审查后又改动未审新实质文件 -> 重新拦截要求补审
  const newFileAfterReview = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5),
    makeEditEntry(6, '/repo/src/d.mjs', 8)
  ]);
  assert.equal(newFileAfterReview.needsReview, true);
  assert.equal(newFileAfterReview.reasonCode, 'modified_after_review');
  assert.deepEqual(newFileAfterReview.postReviewNewFiles, ['src/d.mjs']);
});

test('审查统计：尾窗滑过首笔写入后，同一调用重送不拆批、不重计、不重置上限', t => {
  const env = createDailyReviewEnv();
  t.after(env.cleanup);
  const { dataDir } = env;
  const now = 1_766_000_000_000;
  const conversationId = 'c-review-tail';
  env.addConv(conversationId);
  env.setQuota({ now });
  const last = makeEditEntry(4, '/demo-project/src/b.mjs', 70);
  const single = analyzeCurrentTurnDailyReview([last]).writeAnchor;
  last.tool_calls.push(...makeEditEntry(4, '/demo-project/src/c.mjs', 70).tool_calls);
  assert.notEqual(analyzeCurrentTurnDailyReview([last]).writeAnchor, single);
  const transcript = env.writeTranscript(conversationId, [
    { type: 'USER_INPUT', step_index: 1 }, makeEditEntry(2, '/demo-project/src/a.mjs'),
    { type: 'GENERIC', step_index: 3, content: 'x'.repeat(1024 * 1024) }, last
  ]);
  const commit = (id, offset) => dispatchHookEvent('PreToolUse', {
    conversationId, workspacePaths: [env.workspaceRoot], lastUserInput: '提交',
    toolCall: { id, name: 'run_command', args: { CommandLine: 'git commit -m check' } }
  }, { ...env, now: now + offset });
  assert.equal(commit('a', 0).decision, 'deny');
  appendFileSync(transcript, JSON.stringify({ type: 'GENERIC', step_index: 5, content: 'y'.repeat(1024 * 1024) }) + '\n');
  assert.equal(commit('a', 1).decision, 'deny');
  assert.equal(readDailyReviewStats({ dataDir }).totalIntercepted, 1);
  assert.equal(commit('b', 2).decision, 'deny');
  assert.equal(commit('c', 3).decision, 'allow');
  const stats = readDailyReviewStats({ dataDir, reconcileEvents: true });
  assert.equal(stats.totalIntercepted, 2);
  assert.equal(stats.failOpenCapped, 1);
  assert.equal(stats.reconciliation.batches, 1);
  assert.equal(stats.reconciliation.matched, 2);
  assert.equal(readEvents({ dataDir, rule: 'daily_review_before_commit', action: 'deny' }).length, 2);
});

test('审查统计：静默探测不消耗首拦，重送不占上限，双出口同批只合并批次数', () => {
  const env = createDailyReviewEnv();
  const now = 1_766_000_000_000;
  const { dataDir } = env;
  const conversationId = 'c-review-probe';
  const payload = { conversationId, workspacePaths: [env.workspaceRoot], lastUserInput: '提交' };
  const commit = (ts, id = 'call-a') => dispatchHookEvent('PreToolUse', {
    ...payload, toolCall: { id, name: 'run_command', args: { CommandLine: 'git commit -m check' } }
  }, { ...env, now: ts });
  try {
    env.addConv(conversationId);
    env.setQuota({ now });
    env.writeTranscript(conversationId, [{ type: 'USER_INPUT', step_index: 1 }, makeEditEntry(2, '/demo-project/src/a.mjs', 70)]);
    enableSilentMode({ dataDir, now });
    assert.equal(commit(now).decision, 'allow');
    assert.equal(readDailyReviewStats({ dataDir }).totalIntercepted, 0);
    clearSilentMode({ dataDir });
    // 初次累计被锁占用，仅审计有记录。宿主重送只补计一次，仍留一次真实兜底机会。
    const lock = `${getDailyReviewStatsPath(dataDir)}.lock`;
    mkdirSync(lock);
    assert.equal(commit(now + 1).decision, 'deny');
    rmSync(lock, { recursive: true });
    assert.equal(commit(now + 2).decision, 'deny');
    assert.equal(commit(now + 3).decision, 'deny');
    assert.equal(dispatchHookEvent('Stop', { ...payload, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0 },
      { ...env, now: now + 4 }).decision, 'continue');
    assert.equal(commit(now + 5, 'call-b').decision, 'allow');
    const stats = readDailyReviewStats({ dataDir, reconcileEvents: true });
    assert.equal(stats.totalIntercepted, 2);
    assert.equal(stats.failOpenCapped, 1);
    assert.equal(stats.reconciliation.silent, 1);
    assert.equal(stats.reconciliation.status, 'matched');
    assert.equal(stats.reconciliation.batches, 1);
    assert.equal(stats.reconciliation.matched, 2);
    assert.equal(readEvents({ dataDir, rule: 'daily_review_before_commit', action: 'deny' }).length, 1);
  } finally { env.cleanup(); }
});

test('日常双出口确定性守卫全链路：PreToolUse(git commit) 拦截 + Stop 兜底 + 2 次上限防锁死 + 全豁免边界与通道 C 覆写', () => {
  const env = createDailyReviewEnv();
  const now = 1_766_000_000_000;
  try {
    const convId = 'c-daily-main';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 写入 3 个实质文件（无独立审查；路径用真实项目目录，避开 isSubstantiveCodePath 对系统 temp 目录的排除）
    env.writeTranscript(convId, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/one.mjs', 12),
      makeEditEntry(3, '/demo-project/src/two.mjs', 12),
      makeEditEntry(4, '/demo-project/src/three.mjs', 12)
    ]);

    // 1) 非 commit 的 run_command 快速放行
    const nonCommit = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
    }, { ...env, now });
    assert.deepEqual(nonCommit, { decision: 'allow' });

    // 2) git commit 被出口 A 拦截（第 1 次），文案必须自带 skills/review/SKILL.md 与 docs/review-checklist.md 路径防压缩失忆
    const commit1 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块并提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: update"' } }
    }, { ...env, now: now + 10 });
    assert.equal(commit1.decision, 'deny');
    assert.match(commit1.reason, /提交前拦截/);
    assert.match(commit1.reason, /skills\/review\/SKILL\.md/);
    assert.match(commit1.reason, /docs\/review-checklist\.md/);
    assert.match(commit1.reason, /src\/one\.mjs/);

    // 3) 同一批改动若不审直接 Stop -> 出口 B 触发第 2 次强警告拦截
    const stop2 = dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '帮我改完这三个模块'
    }, { ...env, now: now + 20 });
    assert.equal(stop2.decision, 'continue');
    assert.match(stop2.reason, /收尾兜底/);
    assert.match(stop2.reason, /第 2\/2 次警告/);

    // 4) 达到 maxInterceptsPerBatch=2 后第 3 次 Fail-Open 放行，绝不锁死用户
    const commit3 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "force"' } }
    }, { ...env, now: now + 30 });
    assert.deepEqual(commit3, { decision: 'allow' });

    // 5) 审计事件记录齐全
    const rules = readEvents({ dataDir: env.dataDir, limit: 20 }).map((e) => e.rule);
    assert.ok(rules.includes('daily_review_before_commit'));
    assert.ok(rules.includes('stop_require_daily_review'));

    // 6) 用户单次跳过、低配额、定时自动化可豁免；协作意图或只读计划不等于工程接管。
    const convExempt = 'c-daily-exempt';
    env.addConv(convExempt);
    env.writeTranscript(convExempt, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/x.mjs', 70)
    ]);

    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '快速提交 #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "skip"' } }
    }, { ...env, now: now + 40 }), { decision: 'allow' });

    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 并行改造',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "swarm"' } }
    }, { ...env, now: now + 50 }).decision, 'deny');

    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      isAutomation: true,
      lastUserInput: '定时汇总提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "auto"' } }
    }, { ...env, now: now + 60 }), { decision: 'allow' });

    // 低配额保护区自动豁免（防与低配额禁新派子代理死锁）
    env.setQuota({ fiveHourPct: 2, weeklyPct: 50, now: now + 70 });
    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '收尾提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "lowquota"' } }
    }, { ...env, now: now + 70 }), { decision: 'allow' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now: now + 80 });

    // 只读调研计划不接管实质代码改动
    const convSwarmBp = 'c-daily-bp';
    env.addConv(convSwarmBp);
    env.writeTranscript(convSwarmBp, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/z.mjs', 70)
    ]);
    initBlueprint({
      kind: 'research',
      projectTitle: '调研',
      goal: '只读调研',
      phases: [{ id: 'P1', title: '调研' }]
    }, { workspaceRoot: env.workspaceRoot, conversationId: convSwarmBp, dataDir: env.dataDir, now: now + 85 });
    assert.equal(dispatchHookEvent('PreToolUse', {
      conversationId: convSwarmBp,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交笔记',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "notes"' } }
    }, { ...env, now: now + 90 }).decision, 'deny');

    // 7) PreInvocation 通道 C：默认态静默；关闭时注覆写，恢复时补恢复声明
    const convCh = 'c-daily-channel-c';
    env.addConv(convCh);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 1,
      lastUserInput: '普通对话'
    }, { ...env, now: now + 100 }), {});

    saveSettings({ modules: { quotaGuard: { dailyReview: { enabled: false } } } }, { dataDir: env.dataDir });
    const offInj = dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 2,
      lastUserInput: '继续'
    }, { ...env, now: now + 110 });
    assert.equal(offInj.injectSteps?.length, 1);
    assert.match(offInj.injectSteps[0].systemMessage.systemMessage, /日常代码审查护卫: 关闭/);

    // 重复调用去重不刷屏
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 3,
      lastUserInput: '继续'
    }, { ...env, now: now + 120 }), {});

    // 恢复默认开启态补发 1 行恢复声明
    saveSettings({ modules: { quotaGuard: { dailyReview: { enabled: true } } } }, { dataDir: env.dataDir });
    const onInj = dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 4,
      lastUserInput: '继续'
    }, { ...env, now: now + 130 });
    assert.equal(onInj.injectSteps?.length, 1);
    assert.match(onInj.injectSteps[0].systemMessage.systemMessage, /日常代码审查护卫: 已恢复开启/);
  } finally {
    env.cleanup();
  }
});

test('日常审查守卫与 UI Craft 静态扫描并轨: 涉前端改动附带锚点与扫描线索、关闭 staticAuditEnabled 跳过、小改与纯后端不附带', () => {
  const env = createDailyReviewEnv();
  const now = 1_766_100_000_000;
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 1) analyzeCurrentTurnDailyReview 精确筛选 frontendFiles（排除 docs/review.html 与测试文件）
    const mixedAnalysis = analyzeCurrentTurnDailyReview([
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 25),
      makeEditEntry(3, 'src/ui/app.ts', 25),
      makeEditEntry(4, 'docs/review.html', 40),
      makeEditEntry(5, 'test/modal.test.tsx', 40),
      makeEditEntry(6, 'src/core/service.mjs', 25)
    ]);
    assert.deepEqual(mixedAnalysis.frontendFiles, ['src/components/BadModal.vue', 'src/ui/app.ts']);

    // 在独立临时工作区内写入真实前端源码，供 auditFrontendFiles(frontendFiles, { cwd }) 读取
    mkdirSync(join(env.workspaceRoot, 'src', 'components'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, 'src', 'styles'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, 'src', 'core'), { recursive: true });
    const badVueSource = [
      '<template>',
      '  <div class="card" @click="open" style="transition: all 0.2s;">',
      '    <button style="outline: none;" placeholder="请输入内容">打开</button>',
      '  </div>',
      '</template>',
      '<style>',
      '.card { transition: all 0.3s ease; outline: none; }',
      '</style>'
    ].join('\n');
    const badCssSource = '.btn:focus { outline: none; }\n.panel { transition: all 0.2s; }\n';
    writeFileSync(join(env.workspaceRoot, 'src', 'components', 'BadModal.vue'), badVueSource, 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'styles', 'bad.css'), badCssSource, 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'core', 'api.mjs'), 'export const ok = true;\n', 'utf8');

    // 2) 纯前端小改（1 个文件 10 行，未达 3 文件 / 60 行阈值）仍按既有阈值放行，绝不额外拦截
    const convSmallUi = 'c-daily-ui-small';
    env.addConv(convSmallUi);
    env.writeTranscript(convSmallUi, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 10)
    ]);
    const smallCommit = dispatchHookEvent('PreToolUse', {
      conversationId: convSmallUi,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '小修按钮样式并提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "style: tweak"' } }
    }, { ...env, now });
    assert.deepEqual(smallCommit, { decision: 'allow' });

    // 3) 达到审查阈值且含前端文件改动 -> git commit 与 Stop 拦截附带 ui-craft 锚点及静态扫描摘要（不增加额外拦截轮次）
    const convUi = 'c-daily-ui-main';
    env.addConv(convUi);
    env.writeTranscript(convUi, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 25),
      makeEditEntry(3, 'src/styles/bad.css', 25),
      makeEditEntry(4, 'src/core/api.mjs', 25)
    ]);
    const commitHit = dispatchHookEvent('PreToolUse', {
      conversationId: convUi,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '完成前端弹窗与样式改造并提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: modal"' } }
    }, { ...env, now: now + 10 });
    assert.equal(commitHit.decision, 'deny');
    assert.match(commitHit.reason, /skills\/ui-craft\/SKILL\.md/);
    assert.match(commitHit.reason, /BadModal\.vue/);

    const expectedAudit = formatUiAuditFindings(
      auditFrontendFiles(['src/components/BadModal.vue', 'src/styles/bad.css'], { cwd: env.workspaceRoot }),
      { maxItems: 6 }
    ).trim();
    assert.ok(expectedAudit.length > 0, '静态扫描应对含已知硬伤的前端夹具命中线索');
    assert.ok(commitHit.reason.includes(expectedAudit), '命中静态规则时应直接拼入静态扫描摘要');

    // 第 2 次（Stop 出口）同样附带 ui-craft 锚点；第 3 次达到 maxInterceptsPerBatch=2 仍按原上限放行
    const stopHit = dispatchHookEvent('Stop', {
      conversationId: convUi,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成改造'
    }, { ...env, now: now + 20 });
    assert.equal(stopHit.decision, 'continue');
    assert.match(stopHit.reason, /skills\/ui-craft\/SKILL\.md/);

    const commitBypass = dispatchHookEvent('PreToolUse', {
      conversationId: convUi,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "ship"' } }
    }, { ...env, now: now + 30 });
    assert.deepEqual(commitBypass, { decision: 'allow' });

    // 4) 关闭 staticAuditEnabled 时跳过静态扫描与前端工艺并轨（日常审查本身照常触发）
    const convAuditOff = 'c-daily-ui-audit-off';
    env.addConv(convAuditOff);
    env.writeTranscript(convAuditOff, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 25),
      makeEditEntry(3, 'src/styles/bad.css', 25),
      makeEditEntry(4, 'src/core/api.mjs', 25)
    ]);
    saveSettings({ modules: { quotaGuard: { uiCraft: { staticAuditEnabled: false } } } }, { dataDir: env.dataDir });
    const commitAuditOff = dispatchHookEvent('PreToolUse', {
      conversationId: convAuditOff,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: modal"' } }
    }, { ...env, now: now + 40 });
    assert.equal(commitAuditOff.decision, 'deny');
    assert.match(commitAuditOff.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/skills\/ui-craft\/SKILL\.md/.test(commitAuditOff.reason), false);
    assert.equal(/前端静态扫描线索/.test(commitAuditOff.reason), false);

    // 5) 恢复默认后纯后端改动（及仅含 docs/review.html）绝不附带前端锚点
    saveSettings({ modules: { quotaGuard: { uiCraft: { enabled: true, staticAuditEnabled: true } } } }, { dataDir: env.dataDir });
    const convBackend = 'c-daily-backend-only';
    env.addConv(convBackend);
    env.writeTranscript(convBackend, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/core/a.mjs', 25),
      makeEditEntry(3, 'src/core/b.mjs', 25),
      makeEditEntry(4, 'docs/review.html', 30)
    ]);
    const commitBackend = dispatchHookEvent('PreToolUse', {
      conversationId: convBackend,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交后端',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: api"' } }
    }, { ...env, now: now + 50 });
    assert.equal(commitBackend.decision, 'deny');
    assert.match(commitBackend.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/skills\/ui-craft\/SKILL\.md/.test(commitBackend.reason), false);

    // 6) M4：多工作区（[backendWs, frontendWs]）相对路径在次工作区命中静态扫描，且 #skip-ui-craft 跳过前端锚点与扫描但保留日常审查
    const backendWs = join(env.root, 'ws-backend-only');
    const frontendWs = join(env.root, 'ws-frontend-second');
    mkdirSync(join(backendWs, 'src', 'api'), { recursive: true });
    mkdirSync(join(frontendWs, 'src', 'components'), { recursive: true });
    mkdirSync(join(frontendWs, 'src', 'styles'), { recursive: true });
    writeFileSync(join(backendWs, 'src', 'api', 'server.mjs'), 'export const s = 1;\n', 'utf8');
    writeFileSync(join(frontendWs, 'src', 'components', 'BadModal.vue'), badVueSource, 'utf8');
    writeFileSync(join(frontendWs, 'src', 'styles', 'bad.css'), badCssSource, 'utf8');

    const convMultiWs = 'c-daily-multi-ws';
    env.addConv(convMultiWs);
    env.writeTranscript(convMultiWs, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 25),
      makeEditEntry(3, 'src/styles/bad.css', 25),
      makeEditEntry(4, 'src/api/server.mjs', 25)
    ]);
    const commitMultiWs = dispatchHookEvent('PreToolUse', {
      conversationId: convMultiWs,
      workspacePaths: [backendWs, frontendWs],
      lastUserInput: '跨工作区提交前端改动',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: multi-ws"' } }
    }, { ...env, now: now + 60 });
    assert.equal(commitMultiWs.decision, 'deny');
    assert.match(commitMultiWs.reason, /前端静态扫描线索/);
    assert.match(commitMultiWs.reason, /src\/components\/BadModal\.vue/);

    const convSkipUi = 'c-daily-skip-ui-craft';
    env.addConv(convSkipUi);
    env.writeTranscript(convSkipUi, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/components/BadModal.vue', 25),
      makeEditEntry(3, 'src/styles/bad.css', 25),
      makeEditEntry(4, 'src/api/server.mjs', 25)
    ]);
    const commitSkipUi = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipUi,
      workspacePaths: [backendWs, frontendWs],
      lastUserInput: '跳过前端扫描直接审查 #skip-ui-craft',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: skip-ui"' } }
    }, { ...env, now: now + 70 });
    assert.equal(commitSkipUi.decision, 'deny');
    assert.match(commitSkipUi.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/skills\/ui-craft\/SKILL\.md/.test(commitSkipUi.reason), false);
    assert.equal(/前端静态扫描线索/.test(commitSkipUi.reason), false);
  } finally {
    env.cleanup();
  }
});

test('日常审查守卫与仓库卫生并轨: allWrittenFiles 覆盖非实质文件、自动附带线索、#skip-hygiene 与开关控制', () => {
  const env = createDailyReviewEnv();
  const now = 1_766_300_000_000;
  let scratchDir = '';
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 1) analyzeCurrentTurnDailyReview: allWrittenFiles 包含被 substantiveFiles 过滤掉的规则/技能/文档/测试文件，且不改变触发阈值语义
    const mixedSmall = analyzeCurrentTurnDailyReview([
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/a.mjs', 6),
      makeEditEntry(3, 'src/b.mjs', 6),
      makeEditEntry(4, 'rules/AGENTS.md', 80),
      makeEditEntry(5, 'skills/demo/SKILL.md', 80),
      makeEditEntry(6, 'docs/guide.md', 80),
      makeEditEntry(7, 'test/unit.test.mjs', 80)
    ]);
    assert.equal(mixedSmall.meetsThreshold, false, '非实质文件绝不应计入日常代码审查阈值');
    assert.equal(mixedSmall.needsReview, false);
    assert.equal(mixedSmall.substantiveFileCount, 2);
    assert.deepEqual(mixedSmall.substantiveFiles, ['src/a.mjs', 'src/b.mjs']);
    assert.deepEqual(mixedSmall.allWrittenFiles, [
      'src/a.mjs',
      'src/b.mjs',
      'rules/AGENTS.md',
      'skills/demo/SKILL.md',
      'docs/guide.md',
      'test/unit.test.mjs'
    ]);

    // 2) 在独立临时工作区内写入干净源码 + 带 BOM 的 JSON + 损坏 frontmatter 的 SKILL.md + 缺 BOM 的中文 .ps1
    mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, 'config'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, 'skills', 'broken'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, 'scripts'), { recursive: true });

    writeFileSync(join(env.workspaceRoot, 'src', 'one.mjs'), 'export const one = 1;\n', 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'two.mjs'), 'export const two = 2;\n', 'utf8');
    writeFileSync(join(env.workspaceRoot, 'src', 'three.mjs'), 'export const three = 3;\n', 'utf8');
    writeFileSync(
      join(env.workspaceRoot, 'config', 'bad.json'),
      Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"broken":true}\n', 'utf8')])
    );
    writeFileSync(join(env.workspaceRoot, 'skills', 'broken', 'SKILL.md'), '# Missing YAML frontmatter\n', 'utf8');
    writeFileSync(join(env.workspaceRoot, 'scripts', 'cn-no-bom.ps1'), 'Write-Output "中文输出"\n', 'utf8');

    const convAttach = 'c-daily-hygiene-attach';
    env.addConv(convAttach);
    env.writeTranscript(convAttach, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/one.mjs', 10),
      makeEditEntry(3, 'src/two.mjs', 10),
      makeEditEntry(4, 'src/three.mjs', 10),
      makeEditEntry(5, 'config/bad.json', 2),
      makeEditEntry(6, 'skills/broken/SKILL.md', 3),
      makeEditEntry(7, 'scripts/cn-no-bom.ps1', 2)
    ]);

    // PreToolUse(git commit) 出口拦截提示自动附带仓库卫生静态线索
    const commitHit = dispatchHookEvent('PreToolUse', {
      conversationId: convAttach,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '完成修改并准备提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: update"' } }
    }, { ...env, now: now + 10 });
    assert.equal(commitHit.decision, 'deny');
    assert.match(commitHit.reason, /skills\/review\/SKILL\.md/);
    assert.match(commitHit.reason, /仓库卫生静态线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：/);
    assert.match(commitHit.reason, /config\/bad\.json:1.*json_utf8_bom/);
    assert.match(commitHit.reason, /skills\/broken\/SKILL\.md:1.*skill_frontmatter_invalid/);
    assert.match(commitHit.reason, /scripts\/cn-no-bom\.ps1:1.*ps1_missing_bom/);

    // Stop 出口同样自动附带仓库卫生静态线索
    const stopHit = dispatchHookEvent('Stop', {
      conversationId: convAttach,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成修改'
    }, { ...env, now: now + 20 });
    assert.equal(stopHit.decision, 'continue');
    assert.match(stopHit.reason, /仓库卫生静态线索/);
    assert.match(stopHit.reason, /skills\/broken\/SKILL\.md:1/);

    // 3) 带 #skip-hygiene 时跳过仓库卫生线索附带，但保留日常代码审查门禁
    const convSkipHyg = 'c-daily-hygiene-skip';
    env.addConv(convSkipHyg);
    env.writeTranscript(convSkipHyg, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/one.mjs', 10),
      makeEditEntry(3, 'src/two.mjs', 10),
      makeEditEntry(4, 'src/three.mjs', 10),
      makeEditEntry(5, 'config/bad.json', 2),
      makeEditEntry(6, 'skills/broken/SKILL.md', 3)
    ]);
    const commitSkipHyg = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipHyg,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交并跳过卫生检查 #skip-hygiene',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: skip-hyg"' } }
    }, { ...env, now: now + 30 });
    assert.equal(commitSkipHyg.decision, 'deny');
    assert.match(commitSkipHyg.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/仓库卫生静态线索/.test(commitSkipHyg.reason), false);
    assert.equal(/json_utf8_bom|skill_frontmatter_invalid/.test(commitSkipHyg.reason), false);

    // 4) 关闭 reviewAttachEnabled 或 repoHygiene.enabled 时不附带仓库卫生线索
    saveSettings({ modules: { quotaGuard: { repoHygiene: { reviewAttachEnabled: false } } } }, { dataDir: env.dataDir });
    const convNoAttach = 'c-daily-hygiene-no-attach';
    env.addConv(convNoAttach);
    env.writeTranscript(convNoAttach, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/one.mjs', 10),
      makeEditEntry(3, 'src/two.mjs', 10),
      makeEditEntry(4, 'src/three.mjs', 10),
      makeEditEntry(5, 'config/bad.json', 2),
      makeEditEntry(6, 'skills/broken/SKILL.md', 3)
    ]);
    const commitNoAttach = dispatchHookEvent('PreToolUse', {
      conversationId: convNoAttach,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: no-attach"' } }
    }, { ...env, now: now + 40 });
    assert.equal(commitNoAttach.decision, 'deny');
    assert.match(commitNoAttach.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/仓库卫生静态线索/.test(commitNoAttach.reason), false);

    saveSettings({ modules: { quotaGuard: { repoHygiene: { enabled: false, reviewAttachEnabled: true } } } }, { dataDir: env.dataDir });
    const convHygDisabled = 'c-daily-hygiene-disabled';
    env.addConv(convHygDisabled);
    env.writeTranscript(convHygDisabled, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/one.mjs', 10),
      makeEditEntry(3, 'src/two.mjs', 10),
      makeEditEntry(4, 'src/three.mjs', 10),
      makeEditEntry(5, 'config/bad.json', 2)
    ]);
    const commitHygDisabled = dispatchHookEvent('PreToolUse', {
      conversationId: convHygDisabled,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: disabled"' } }
    }, { ...env, now: now + 50 });
    assert.equal(commitHygDisabled.decision, 'deny');
    assert.equal(/仓库卫生静态线索/.test(commitHygDisabled.reason), false);

    // 5) 恢复默认且仅修改干净文件时，不附带仓库卫生静态线索
    saveSettings({ modules: { quotaGuard: { repoHygiene: { enabled: true, reviewAttachEnabled: true } } } }, { dataDir: env.dataDir });
    const convCleanFiles = 'c-daily-hygiene-clean';
    env.addConv(convCleanFiles);
    env.writeTranscript(convCleanFiles, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, 'src/one.mjs', 10),
      makeEditEntry(3, 'src/two.mjs', 10),
      makeEditEntry(4, 'src/three.mjs', 10)
    ]);
    const commitClean = dispatchHookEvent('PreToolUse', {
      conversationId: convCleanFiles,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交干净代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: clean"' } }
    }, { ...env, now: now + 60 });
    assert.equal(commitClean.decision, 'deny');
    assert.match(commitClean.reason, /skills\/review\/SKILL\.md/);
    assert.equal(/仓库卫生静态线索/.test(commitClean.reason), false);

    // 6) R1/R2 回归(M3/R2-m2): 脑区 Artifact、系统 Temp 与 .tiangong/execution-board.md 写入不得进入 allWrittenFiles 或引发误报
    const brainArtifactPath = join(env.appDataDir, 'brain', 'conv-r1', 'implementation_plan.md');
    const pureBrainArtifactPath = 'C:/Users/alice/.gemini/antigravity/brain/conv-r1/walkthrough.md';
    scratchDir = mkdtempSync(join(tmpdir(), 'tg-r1-scratch-'));
    const scratchTmpPath = join(scratchDir, 'scratch-note.md');
    mkdirSync(join(env.appDataDir, 'brain', 'conv-r1'), { recursive: true });
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    const fakeConvUri = 'conversation://' + 'deadbeef-1234-5678-90ab-cdef12345678';
    const fakePersonalPath = ['C:/Users/', 'realperson/proj/demo.txt'].join('');
    writeFileSync(brainArtifactPath, `[ref](${fakeConvUri})\npath=${fakePersonalPath}\n`, 'utf8');
    writeFileSync(scratchTmpPath, `temp=${fakeConvUri}\npath=${fakePersonalPath}\n`, 'utf8');
    writeFileSync(join(env.workspaceRoot, '.tiangong', 'execution-board.md'), `board=${fakeConvUri}\n`, 'utf8');

    const m3Entries = [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, brainArtifactPath, 10),
      makeEditEntry(3, pureBrainArtifactPath, 10),
      makeEditEntry(4, scratchTmpPath, 10),
      makeEditEntry(5, join(env.workspaceRoot, '.tiangong', 'execution-board.md'), 10),
      makeEditEntry(6, 'src/one.mjs', 10),
      makeEditEntry(7, 'src/two.mjs', 10),
      makeEditEntry(8, 'src/three.mjs', 10)
    ];
    const m3Analysis = analyzeCurrentTurnDailyReview(m3Entries);
    assert.deepEqual(m3Analysis.allWrittenFiles, ['src/one.mjs', 'src/two.mjs', 'src/three.mjs']);
    assert.equal(m3Analysis.allWrittenFiles.includes(pureBrainArtifactPath), false);

    const convM3 = 'c-daily-hygiene-m3';
    env.addConv(convM3);
    env.writeTranscript(convM3, m3Entries);

    const commitM3 = dispatchHookEvent('PreToolUse', {
      conversationId: convM3,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交代码',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: m3"' } }
    }, { ...env, now: now + 70 });
    assert.equal(commitM3.decision, 'deny');
    assert.equal(/仓库卫生静态线索/.test(commitM3.reason), false);
    assert.equal(/conversation_uri|personal_abs_path|implementation_plan\.md|walkthrough\.md|scratch-note\.md/.test(commitM3.reason), false);

    const stopM3 = dispatchHookEvent('Stop', {
      conversationId: convM3,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '完成'
    }, { ...env, now: now + 80 });
    assert.equal(stopM3.decision, 'continue');
    assert.equal(/仓库卫生静态线索/.test(stopM3.reason), false);
    assert.equal(/conversation_uri|personal_abs_path|implementation_plan\.md|walkthrough\.md|scratch-note\.md/.test(stopM3.reason), false);
    assert.match(stopM3.reason, /收尾回复完整性提醒/, 'Stop 拦截提示必须附带防吞前一条草稿回复的提醒');
  } finally {
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
    env.cleanup();
  }
});

test('countChangedLines 剥离上下文锚点防放大，审后对已审文件带大上下文小修绝不误触发二次补审', () => {
  const ctxBefore = Array.from({ length: 20 }, (_, i) => `const keepBefore${i} = ${i};`);
  const ctxAfter = Array.from({ length: 20 }, (_, i) => `const keepAfter${i} = ${i};`);

  // 1) 42 行锚点块内仅改 2 行 -> 真实变更行数必须为 2（而非 42）
  const targetA = [...ctxBefore, 'const oldLine1 = 1;', 'const oldLine2 = 2;', ...ctxAfter].join('\n');
  const replaceA = [...ctxBefore, 'const newLine1 = 10;', 'const newLine2 = 20;', ...ctxAfter].join('\n');
  assert.equal(countChangedLines(targetA, replaceA), 2);

  // 2) 中间夹着未改行、两处各改 1 行 -> multiset 扣除公共行后精确返回 2
  const targetB = [...ctxBefore, 'const a = 1;', ...ctxAfter.slice(0, 10), 'const b = 2;', ...ctxAfter.slice(10)].join('\n');
  const replaceB = [...ctxBefore, 'const a = 100;', ...ctxAfter.slice(0, 10), 'const b = 200;', ...ctxAfter.slice(10)].join('\n');
  assert.equal(countChangedLines(targetB, replaceB), 2);

  // 3) 完全相同的块返回 0；纯新增 65 行依然精确返回 65（不放水）
  assert.equal(countChangedLines(targetA, targetA), 0);
  const pureAdd = Array.from({ length: 65 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  assert.equal(countChangedLines('', pureAdd), 65);

  // 3.5) 大块重排 + 改 1 行：LCS 绝不得低估成 1 行；批量编辑 0 变更行空 hunk 不计写入
  const block80 = Array.from({ length: 80 }, (_, i) => `const line_${i} = ${i};`);
  const moved80 = [...block80.slice(40), '// moved', ...block80.slice(0, 40)];
  assert.ok(countChangedLines(block80.join('\n'), moved80.join('\n')) >= 40, '大块代码重排伴随小改不得被低估成 1 行');

  const noopBatchAnalysis = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{
        name: 'fast_apply_edits',
        args: {
          edits: [
            { path: 'src/a.mjs', hunks: [{ target: 'const x = 1;', replacement: 'const x = 1;' }] },
            { path: 'src/b.mjs', hunks: [{ target: 'const y = 2;', replacement: 'const y = 2;' }] },
            { path: 'src/c.mjs', hunks: [{ target: 'const z = 3;', replacement: 'const z = 3;' }] }
          ]
        }
      }]
    }
  ]);
  assert.equal(noopBatchAnalysis.hasSubstantiveWrite, false, '批量编辑全 0 变更行空 hunk 不得计入实质改动');

  // 4) 端到端审后定向小修：3 个已审文件在独立审查后各做 1 次带 40 行锚点但仅改 3 行的 edit_file（总计 9 行 << 60 行）
  const mkAnchoredEdit = (stepIndex, filePath, tag) => ({
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'edit_file',
      args: {
        Path: filePath,
        Target: [...ctxBefore, `const ${tag}Old = 1;`, ...ctxAfter].join('\n'),
        Replacement: [...ctxBefore, `const ${tag}New1 = 1;`, `const ${tag}New2 = 2;`, `const ${tag}New3 = 3;`, ...ctxAfter].join('\n')
      }
    }]
  });

  const entries = [
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, 'src/core/a.mjs', 30),
    makeEditEntry(3, 'src/core/b.mjs', 30),
    makeEditEntry(4, 'src/core/c.mjs', 30),
    {
      type: 'PLANNER_RESPONSE',
      step_index: 5,
      tool_calls: [{
        name: 'invoke_subagent',
        args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '请独立审查上述 3 个核心文件的改动与边界风险' }
      }]
    },
    mkAnchoredEdit(6, 'src/core/a.mjs', 'a'),
    mkAnchoredEdit(7, 'src/core/b.mjs', 'b'),
    mkAnchoredEdit(8, 'src/core/c.mjs', 'c')
  ];

  const analysis = analyzeCurrentTurnDailyReview(entries);
  assert.equal(analysis.needsReview, false, '审后对已审文件带大上下文的小修不得误触发二次补审');
  assert.equal(analysis.reasonCode, 'targeted_fix_after_review');
  assert.equal(analysis.postReviewChangedLines, 9);
});
