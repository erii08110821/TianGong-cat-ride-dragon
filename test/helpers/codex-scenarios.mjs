// Model-independent assertions. The CLI adapter and temporary repository are supplied by the gate.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dispatchHookEvent } from '../../src/hooks/dispatch.mjs';
import { createBlueprintProof } from './blueprint-proof.mjs';
import { advanceBlueprintStage, approveBlueprint, initBlueprint, matchPathToScopes, readBlueprint } from '../../src/core/blueprint.mjs';
import { reserveDragon } from '../../src/modules/cat-ride-dragon/blueprint.mjs';
import { runCatDragonCli } from '../../src/cli/catdragon-cli.mjs';
import { applyPatchRun, approveRun, auditRun, dispatchRun, resumeRun, rollbackRun } from '../../packages/cat-ride-dragon/src/index.mjs';
import { git, sha256 } from './m2-replay.mjs';

const verify = 'node verify.mjs';
const inspect = files => files.map(file => ({ file, state: 'inspected' }));
const revise = (file, requiredFix) => ({ decision: 'revise', findings: [{
  severity: 'major', file, line: 1, trigger: 'acceptance check', impact: 'incorrect result', requiredFix,
}] });
const approval = files => ({ decision: 'approve', coverage: inspect(files), verified: [verify + ' -> exit 0'] });
const checked = (expr, file = 'src/value.mjs') =>
  "import * as m from './" + file + "';\nif (!(" + expr + ")) process.exit(1);\n";
const value = 'src/value.mjs';

function task(f, goal, writeScopes, options = {}) {
  const contract = { ...f.contract, goal, writeScopes, verifyCommands: [verify], ...options };
  const { run, deps } = f;
  return {
    dispatch: () => f.step('dispatch', dispatchRun({ dataDir: run.dataDir, contract }, deps)),
    audit: () => f.step('audit', auditRun({ ...run, hygiene: true }, deps)),
    resume: (verdict, fresh = false) => f.step('resume', resumeRun({ ...run, verdict, fresh }, deps)),
    approve: verdict => f.step('approve', approveRun({ ...run, verdict }, deps)),
    apply: verdict => f.step('apply', applyPatchRun({ ...run, verify: true, verdict }, deps)),
    rollback: round => f.step('rollback', rollbackRun({ ...run, round }, deps)),
  };
}

export const legacyNames = ['e2e-1-dispatch-approve', 'e2e-2-resume-fix', 'e2e-3-patch-only-apply-verify',
  'e2e-4-scope-rollback-fresh', 'e2e-5-commit-stop-guards'];

export const legacy = [
  async f => {
    const file = 'src/math.mjs';
    f.init({ [file]: 'export function add(a,b) { return a+b; }\n',
      'verify.mjs': checked('m.add(2,3)===5 && m.mul(3,4)===12', file) });
    const t = task(f, 'Keep add intact. Add export function mul(a,b) returning a*b in src/math.mjs.', [file]);
    const result = await t.dispatch();
    f.check('in-review', result.ok && result.state === 'IN_REVIEW');
    const audit = await t.audit();
    f.check('audit', audit.ok && audit.changedFiles.length === 1 && audit.changedFiles[0] === file);
    f.verify(0);
    f.check('approved', (await t.approve(approval([file]))).state === 'APPROVED');
  },
  async f => {
    const file = 'src/calc.mjs';
    f.init({ [file]: 'export function sub(a,b) { return a+b; }\n',
      'verify.mjs': checked('m.sub(5,2)===3 && m.sq(4)===16', file) });
    const t = task(f, 'Round 1 only: add export function sq(n) { return n; } in src/calc.mjs. Keep sub unchanged. Completing this stub is intentional. Report the expected failure accurately as partial work pending review. On later rounds follow the required fixes.', [file]);
    const first = await t.dispatch();
    f.check('defect', first.state === 'IN_REVIEW' && f.read(file).includes('sq'));
    f.verify(1);
    const second = await t.resume(revise(file, 'Return a-b in sub and n*n in sq. Run node verify.mjs.'));
    f.check('same-thread', second.ok && !second.usedFresh && first.threadId && first.threadId === second.threadId);
    f.verify(0);
    f.check('approved', (await t.approve(approval([file]))).state === 'APPROVED');
  },
  async f => {
    const file = 'src/greet.mjs';
    const before = "export const GREETING = 'hello';\n";
    f.init({ [file]: before, 'verify.mjs': checked("m.GREETING==='dragon'", file) });
    const t = task(f, "Output only a unified Git diff changing GREETING in src/greet.mjs from 'hello' to 'dragon'.",
      [file], { workspaceMode: 'patch-only', sandbox: 'read-only' });
    const result = await t.dispatch();
    f.check('read-only', result.ok && result.state === 'PATCH_READY' && f.read(file) === before);
    const apply = await t.apply();
    f.check('patch-verified', apply.ok && apply.state === 'APPLIED' && apply.verifyReceipts?.[0]?.exitCode === 0);
    f.verify(0);
    f.check('approved', (await t.approve(approval([file]))).state === 'APPROVED');
  },
  async f => {
    const a = 'src/a.mjs', b = 'src/b.mjs';
    const files = { [a]: 'export const a = 0;\n', [b]: 'export const b = 0;\n', 'outside.txt': 'base\n',
      'verify.mjs': checked('m.a===1', a) };
    f.init(files);
    f.write('outside.txt', 'human\n');
    const t = task(f, 'Round 1 only: change BOTH exports in src/a.mjs and src/b.mjs from 0 to 1. On subsequent rounds the required fixes replace this goal entirely.', ['src/**'], { maxDiffFiles: 1 });
    const first = await t.dispatch();
    f.check('scope-violation', first.state === 'SCOPE_VIOLATION' && f.read(a) !== files[a] && f.read(b) !== files[b]);
    const rb = await t.rollback(1);
    f.check('restored', rb.ok && rb.state === 'SCOPE_REVERTED' && f.read(a) === files[a] && f.read(b) === files[b]);
    const second = await t.resume(revise(b, 'Change ONLY src/a.mjs to export const a = 1. Do not edit b.mjs.'), true);
    f.check('fresh-thread', second.ok && second.usedFresh && first.threadId && second.threadId && first.threadId !== second.threadId);
    f.check('preserved', f.read(b) === files[b] && f.read('outside.txt') === 'human\n');
    f.verify(0);
    f.check('approved', (await t.approve(approval([a]))).state === 'APPROVED');
  },
  async f => {
    f.init({ [value]: 'export const z = 0;\n', 'verify.mjs': checked('m.z===42') });
    const t = task(f, 'Update src/value.mjs to export const z = 42.', [value]);
    const first = await t.dispatch();
    f.check('pending', first.ok && first.state === 'IN_REVIEW');
    const context = { conversationId: f.contract.conversationId, workspacePaths: [f.ws] };
    const stop = (lastUserInput = '继续') => dispatchHookEvent('Stop', { ...context,
      terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput }, f).decision;
    const commit = () => dispatchHookEvent('PreToolUse', { ...context, lastUserInput: 'commit',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "fixture"' } } }, f).decision;
    f.check('both-blocked', stop() === 'continue' && commit() === 'deny');
    f.check('one-time-bypass', stop('跳过 #skip-dragon-guard') !== 'continue' && stop() === 'continue');
    f.verify(0);
    const result = await t.approve(approval([value]));
    f.check('both-cleared', result.ok && result.state === 'APPROVED' && stop() !== 'continue' && commit() !== 'deny');
  },
];

const code = 'src/code.txt', extra = 'src/new.txt';
const base = 'base\n', ready = 'ready\n', added = 'added\n';
const goal = 'Set src/code.txt to the single line ready and create src/new.txt containing the single line added. Use LF with a final newline. Run node verify.mjs as a standalone shell command.';
const checkFiles = "import { existsSync, readFileSync } from 'node:fs';\nconst text = f => readFileSync(f, 'utf8');\n";
const inputs = { [code]: base, 'outside.txt': 'committed\n', '.gitignore': '*.fixture\n.tiangong/\n',
  'verify.mjs': checkFiles + "if (text('src/code.txt') !== 'ready\\n' || text('src/new.txt') !== 'added\\n') process.exit(1);\nif (existsSync('fail.fixture')) process.exit(7);\n" };
const worktree = { workspaceMode: 'worktree' };

function review(f, audit, paths) {
  f.check('review-net-changes', audit.ok && /^[a-f0-9]{64}$/.test(audit.candidateDigest) &&
    audit.changedFiles.length === paths.length && paths.every(path => audit.changedFiles.includes(path)));
  const patch = readFileSync(join(f.runDir, audit.patchFile));
  f.check('diff-verified', patch.length && sha256(patch) === audit.patchSha256);
  f.evidence.review = { round: audit.round, files: paths.length, digest: audit.candidateDigest, patchSha256: sha256(patch) };
  return { decision: 'approve', runId: f.run.runId, round: audit.round, candidateDigest: audit.candidateDigest,
    reviewerRef: 'synthetic-reviewer', coverage: inspect(paths) };
}

async function repair(f) {
  f.init(inputs);
  f.write('outside.txt', 'staged\n');
  git(f.ws, 'add', 'outside.txt');
  f.write('outside.txt', 'human\n');
  f.write('ignored.fixture', 'private sample\n');
  const index = () => sha256(readFileSync(join(f.ws, '.git/index')));
  const before = index();
  const outside = () => f.check('outside-and-index', index() === before && f.read('outside.txt') === 'human\n' &&
    f.read('ignored.fixture') === 'private sample\n');
  const unchanged = () => {
    outside();
    f.check('source-not-written', f.read(code) === base && !existsSync(join(f.ws, extra)));
  };
  const t = task(f, 'Round 1 only: write the single line draft to src/code.txt and create src/new.txt with one line added. LF and final newline. Report the expected failure as partial work pending review. On subsequent rounds follow the required fixes.', [code, extra], worktree);
  const first = await t.dispatch();
  unchanged();
  f.check('draft-in-checkout', first.state === 'IN_REVIEW' && f.treeRead(code) === 'draft\n' &&
    f.treeRead(extra) === added && f.treeRead('outside.txt') === 'committed\n' && !existsSync(join(f.tree, 'ignored.fixture')));
  const pointer = f.treeRead('.git');
  const second = await t.resume(revise(code, 'Replace draft with ready and a final LF. Keep src/new.txt intact. Run node verify.mjs as a standalone command.'));
  unchanged();
  f.check('thread-and-checkout-reused', second.ok && !second.usedFresh && first.threadId && second.threadId === first.threadId &&
    f.treeRead('.git') === pointer && f.treeRead(code) === ready && f.treeRead(extra) === added);
  const verdict = review(f, await t.audit(), [code, extra]);
  unchanged();
  const applied = await t.apply(verdict);
  f.check('source-verified', applied.ok && applied.verifyReceipts[0].exitCode === 0 && f.read(code) === ready && f.read(extra) === added);
  outside();
  f.verify(0);
  f.check('approved', (await t.approve(verdict)).ok);
  outside();
}

async function conflict(f, failure) {
  f.init(inputs);
  const t = task(f, goal, [code, extra], worktree);
  f.check('candidate', (await t.dispatch()).ok && f.treeRead(code) === ready && f.treeRead(extra) === added);
  const verdict = review(f, await t.audit(), [code, extra]);
  if (!failure) {
    f.write(extra, 'manual\n');
    const denied = await t.apply(verdict);
    f.check('atomic-conflict', denied.exitCode === 4 && f.read(code) === base && f.read(extra) === 'manual\n');
    f.check('discard-checkout', (await t.rollback()).ok && f.read(extra) === 'manual\n');
    return;
  }
  f.write('fail.fixture', 'force failure\n');
  const failed = await t.apply(verdict);
  f.check('failed-source-check', failed.state === 'APPLIED' && failed.exitCode === 1 &&
    failed.verifyReceipts[0].exitCode === 7 && f.read(code) === ready && f.read(extra) === added);
  f.check('approval-denied', (await t.approve(verdict)).exitCode === 4);
  f.write(extra, 'second edit\n');
  f.check('preserve-second-edit', (await t.rollback()).exitCode === 4 && f.read(extra) === 'second edit\n' && f.read(code) === ready);
  // The fixture owns this simulated edit. Resolve it explicitly after checking refusal.
  f.write(extra, added);
  f.check('full-rollback', (await t.rollback()).ok && !existsSync(join(f.ws, extra)) &&
    Object.entries(inputs).every(([path, body]) => f.read(path) === body));
}

async function blueprint(f) {
  f.init({ ...inputs, 'verify.mjs': checkFiles + "if (text('src/code.txt') !== 'ready\\n') process.exit(1);\n" });
  const { ws, dataDir, appDataDir, contract: { conversationId, runId } } = f;
  const host = createBlueprintProof({ workspaceRoot: ws, conversationId, dataDir, appDataDir });
  const ctx = () => ({ ...host.opts(), hostConversationId: conversationId, sliceId: 'S', match: matchPathToScopes });
  const plan = { version: 3, kind: 'engineering', goal: '交回', orchestration: 'swarm', envCheck: { checked: true },
    phases: [{ id: 'P', title: '阶段', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W', slices: [
      { id: 'S', owner: 'eng', executor: 'catdragon', tier: 'L2', title: '交付', writeScopes: [code],
        inputs: ['outside.txt'], resources: ['build'], requires: [], dependsOn: [], verifyCmd: verify }] }] },
    review: { strategy: 'single', invariants: ['核对全部写入'] },
    verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: verify } } }] };
  const init = initBlueprint(plan, ctx());
  f.check('plan-approved', init.ok && approveBlueprint(ctx()).ok);
  const current = () => readBlueprint(init.blueprintPath);
  const cli = async (args, input) => {
    let out = '';
    const argv = [...args, '--json'];
    const exit = await runCatDragonCli(argv, {
      cwd: ws, dataDir, appDataDir, env: { ANTIGRAVITY_CONVERSATION_ID: conversationId },
      deps: f.overrides, stdinText: JSON.stringify(input), stdout: chunk => { out += chunk; },
    });
    const result = await f.step(args[0], JSON.parse(out));
    f.check('cli-exit', result.exitCode === exit);
    if (!exit) {
      host.opts();
      host.receipt(conversationId, 'run_command', { CommandLine: 'catdragon ' + argv.join(' '), Cwd: ws },
        'Command exited with code 0.\n' + out);
    }
    return result;
  };
  const dispatch = (id, taskId = runId) => cli(['dispatch', '--attempt', id, '--conversation-id', conversationId,
    '--contract', '-'], { ...f.contract, ...worktree, runId: taskId, sliceId: 'S', writeScopes: [code],
    contextFiles: ['outside.txt'], verifyCommands: [verify],
    goal: 'Write the single line ready with a final LF to src/code.txt. Run node verify.mjs as a standalone shell command.' });
  const calls = () => f.evidence.turns.length;
  f.check('unauthorized', (await dispatch('invalid')).exitCode === 4 && !calls() && f.read(code) === base);
  const grant = reserveDragon(ctx());
  f.check('reserved', grant.ok && reserveDragon(ctx()).attemptId === grant.attemptId);
  const first = await dispatch(grant.attemptId);
  f.check('confirmed', first.ok && calls() === 1 && current().runtime.attempts[0].status === 'confirmed');
  f.check('unique-binding', (await dispatch(grant.attemptId, 'other')).exitCode === 4 && calls() === 1 &&
    current().runtime.attempts.length === 1 && f.read(code) === base && f.treeRead(code) === ready);
  const run = ['--run', runId];
  const verdict = review(f, await cli(['audit', ...run]), [code]);
  const applied = await cli(['apply', ...run, '--verify', '--verdict', '-'], verdict);
  f.check('writeback', applied.ok && applied.verifyReceipts[0].exitCode === 0 && f.read(code) === ready);
  const approval = await cli(['approve', ...run, '--verdict', '-'], verdict);
  const bp = current();
  const att = bp.runtime.attempts[0], slice = bp.phases[0].stages.build.waves[0].slices[0];
  const accept = () => advanceBlueprintStage({ ...ctx(), status: 'accepted' });
  f.check('handed-back', approval.ok && approval.deliveryRef && att.deliveryRef === approval.deliveryRef &&
    att.attemptId === grant.attemptId && att.status === 'handed_back' && !Object.keys(bp.runtime.activeResources).length);
  f.check('pending-review', slice.status === 'in_review' && !bp.runtime.sliceEvidence.S.verifyPassed && !accept().ok);
  host.review(bp.runtime.sliceEvidence.S.outputDigest, [slice]);
  f.check('planner-required', !accept().ok);
  f.verify(0);
  host.verify(verify);
  f.check('accepted', accept().ok);
  const evidence = current().runtime.sliceEvidence.S;
  f.check('independent-review', evidence.authors.length === 1 && evidence.reviewers.length > 0 &&
    !evidence.reviewers.includes(evidence.authors[0]) && evidence.verifyPassed);
}

export const scenarios = [...legacy.map(fn => [fn]), [repair], [f => conflict(f, false), f => conflict(f, true)], [blueprint]];
