import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { advanceBlueprintStage, findBlueprintSlice, getWorkspaceBlueprintPath, readBlueprint } from '../../src/core/blueprint.mjs';
import { dispatchHookEvent } from '../../src/hooks/dispatch.mjs';

// 与工程依赖图端到端回归使用相同的宿主回执格式。只生成隔离的宿主事实，
// 租约、快照、验收结果和阶段联动都由生产入口生成，不写蓝图状态或本地证明。
export function createBlueprintProof({ workspaceRoot, conversationId, dataDir, appDataDir, now: start }) {
  let now = start ?? Date.now();
  assert.ok(workspaceRoot && conversationId && dataDir && appDataDir);
  if (!existsSync(join(workspaceRoot, '.git'))) {
    execFileSync('git', ['-C', workspaceRoot, 'init', '-q'], {
      windowsHide: true, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    });
  }
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY, agent_name text, parent_conversation_id text,
      killed numeric, status text, last_modified_time datetime)`);
    const cols = db.prepare('PRAGMA table_info(conversation_summaries)').all().map(col => col.name);
    for (const column of ['project_id', 'workspace_uris']) {
      if (!cols.includes(column)) db.exec(`ALTER TABLE conversation_summaries ADD COLUMN ${column} text DEFAULT ''`);
    }
  } finally { db.close(); }

  const model = 'gemini-4-neon-xhigh';
  const opts = () => {
    now = start === undefined ? Math.max(Date.now(), now + 1) : now + 1;
    return { workspaceRoot, conversationId, dataDir, appDataDir, now };
  };
  const current = () => readBlueprint(getWorkspaceBlueprintPath(workspaceRoot));
  const advance = patch => {
    const result = advanceBlueprintStage({ ...opts(), ...patch });
    assert.equal(result.ok, true, `${JSON.stringify(patch)}: ${result.code} ${result.message}`);
    return result;
  };
  function member(name = '') {
    const id = name ? `${conversationId}-${name}` : conversationId;
    const connection = new DatabaseSync(dbPath);
    try {
      connection.prepare(`INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
        VALUES (?, ?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?, 'fixture', ?)`)
        .run(id, name, name ? conversationId : '', name ? 1 : 0, new Date(now).toISOString(), JSON.stringify([pathToFileURL(workspaceRoot).href]));
    } finally { connection.close(); }
    return id;
  }
  member();
  function receipt(id, name, args, content, actualModel = model) {
    const dir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const entries = [
      { type: 'PLANNER_RESPONSE', model: actualModel, created_at: new Date(++now).toISOString(), tool_calls: [{ name, args }] },
      { type: 'GENERIC', status: 'DONE', created_at: new Date(++now).toISOString(), content }
    ];
    const body = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
    for (const file of ['transcript.jsonl', 'transcript_full.jsonl']) appendFileSync(join(dir, file), body);
  }
  const verify = CommandLine => receipt(conversationId, 'run_command', { CommandLine }, 'Command exited with code 0.\n');
  const fileFor = slice => {
    const scope = slice.writeScopes[0].replace(/\/\*\*$/, '/');
    return join(workspaceRoot, scope, /\.[a-z]+$/i.test(scope) ? '' : 'index.mjs');
  };
  let reviewIndex = 0;
  function review(digest, slices) {
    assert.match(digest, /^[a-f0-9]{64}$/);
    const id = member(`reviewer-${++reviewIndex}`);
    for (const slice of slices) {
      const Path = fileFor(slice);
      receipt(id, 'read_file', { Path }, `Showing lines 1-1 of 1\n1: ${readFileSync(Path, 'utf8')}`);
    }
    receipt(id, 'post_message', { text: `TG-REVIEW ${digest} PASS 0/0/0\n已逐项核对导出值与写入范围，无遗漏。` }, 'Posted message.');
  }
  function accept(sliceId) {
    const bp = current();
    const { slice } = findBlueprintSlice(bp, sliceId);
    const repair = bp.runtime.attempts.find(a => a.sliceId === sliceId && a.mode === 'repair' && a.status === 'reserved');
    const writer = repair?.memberName || slice.owner;
    const actualModel = repair?.model || (slice.tier === 'L1' ? model : 'gemini-4-hydrogen-xhigh');
    if (slice.status === 'pending' || repair) {
      const dispatch = dispatchHookEvent('PreToolUse', {
        conversationId, workspacePaths: [workspaceRoot], lastUserInput: '继续实施',
        toolCall: { id: `dispatch-${writer}`, name: 'swarm', args: { action: 'add', name: writer, model: actualModel, brief: `实施 ${sliceId}` } }
      }, opts());
      assert.equal(dispatch.decision, 'allow', dispatch.reason);
    } else assert.equal(slice.status, 'in_progress');
    const Path = fileFor(slice);
    mkdirSync(dirname(Path), { recursive: true });
    writeFileSync(Path, `export const value = '${sliceId}-${writer}';\n`);
    receipt(member(writer), 'write_file', { Path }, 'Wrote file.', actualModel);
    advance({ sliceId, status: 'in_review' });
    review(current().runtime.sliceEvidence[sliceId].outputDigest, [slice]);
    verify(slice.verifyCmd);
    advance({ sliceId, status: 'accepted' });
  }
  function land(phaseId) {
    const phase = () => current().phases.find(p => p.id === phaseId);
    if (phase().stages.freeze.status !== 'completed') advance({ phaseId, stage: 'freeze' });
    const slices = phase().stages.build.waves.flatMap(w => w.slices);
    for (const slice of slices) if (slice.status !== 'accepted') accept(slice.id);
    advance({ phaseId, stage: 'review', status: 'in_progress' });
    review(phase().checkpoint.digest, slices);
    advance({ phaseId, stage: 'review' });
    for (const cmd of new Set([...slices.map(s => s.verifyCmd), phase().stages.land.regressionCmd])) verify(cmd);
    advance({ phaseId, stage: 'verify' });
    return advance({ phaseId, stage: 'land' });
  }
  return { advance, accept, land, opts, receipt, member, review, verify };
}
