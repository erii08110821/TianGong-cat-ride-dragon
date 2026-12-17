import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { advanceBlueprintStage, BLUEPRINT_REL_PATH, writeBlueprint } from '../src/core/blueprint.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { insertFrictionSignals, openEvolutionDb, recordWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const now = Date.now();
const cid = 'fixture-blueprint-child';
const parent = 'fixture-blueprint-parent';
const marker = 'PrivateReplyMarker';
const derived = ['contextSummary', 'isChild', 'parentConversationId', 'verifiedWorkspaceHash', 'blueprintConversationVerified'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-verify-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'plan'), b = join(root, 'other');
  const dataDir = join(root, 'data'), appDataDir = join(root, 'app');
  const log = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  for (const dir of [join(a, '.tiangong'), b, dataDir, log]) mkdirSync(dir, { recursive: true });
  const hash = workspaceHash(a);
  const opts = { appDataDir, dataDir, now };
  assert.ok(recordWorkspaceMeta(hash, { ...opts, workspaceRoot: a }));
  return {
    ...opts, hash, a, b,
    db(fn) {
      const db = openEvolutionDb({ dataDir });
      try { return fn(db); } finally { db.close(); }
    },
    rows() {
      return this.db(db => db.prepare("SELECT * FROM friction_signals WHERE signal_type='degrade_event' ORDER BY id").all())
        .map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));
    },
    summary(ws) {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      try {
        db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, parent_conversation_id TEXT, workspace_uris TEXT)');
        const put = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?)');
        const project = ws === a ? 'same' : ws ? 'other' : 'outside-of-project';
        const uri = ws ? pathToFileURL(ws).href : '';
        put.run(cid, project, parent, uri);
        put.run(parent, project, '', uri);
      } finally { db.close(); }
    },
    run(overrides = {}) {
      return collectFrictionSignalsOnce({ ...opts, ...overrides });
    },
    advance() {
      writeFileSync(join(log, 'transcript.jsonl'), JSON.stringify({
        type: 'PLANNER_RESPONSE', ts: now - 250, content: marker
      }) + '\n');
      const stage = (id, status) => ({
        id, stages: { verify: { mode: 'degraded', status, degradedReason: '缺少数据库' } }
      });
      writeBlueprint(join(a, BLUEPRINT_REL_PATH), {
        // 只读调研的降级事件也须校验宿主工作区；不能用旧工程手填验收模拟采集。
        kind: 'research', id: 'scope', workspaceRoot: a, activeConversationId: cid, status: 'executing', createdAt: now - 800,
        phases: [stage('one', 'pending'), stage('two', 'completed')]
      });
      assert.ok(advanceBlueprintStage({
        ...opts, workspaceRoot: a, conversationId: cid, phaseId: 'one', stage: 'verify', status: 'completed'
      }).ok);
    }
  };
}

function onlyEvent(row, fixture) {
  assert.equal(row.workspace_hash, fixture.hash);
  assert.equal(row.payload.source, 'blueprint');
  assert.equal(row.payload.quote, '缺少数据库');
  for (const key of derived) assert.equal(Object.hasOwn(row.payload, key), false, key);
  assert.equal(JSON.stringify(row).includes(marker), false);
}

for (const mode of ['same', 'other', 'outside', 'missing']) {
  test('蓝图推进和快照只允许会话工作区独立核验一致时附上文 ' + mode, t => {
    const f = fixture(t);
    if (mode !== 'missing') f.summary(mode === 'same' ? f.a : mode === 'other' ? f.b : '');
    f.advance();
    // 外部调用者传来的事件哈希不是会话摘要，不能替代认证。
    assert.equal(f.run({ workspaceByConversation: { [cid]: f.hash } }).inserted, 2);
    const rows = f.rows();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      if (mode === 'same') {
        assert.equal(row.payload.blueprintConversationVerified, true);
        assert.equal(row.payload.verifiedWorkspaceHash, f.hash);
        assert.equal(row.payload.isChild, true);
        assert.equal(row.payload.parentConversationId, parent);
        assert.equal(row.payload.contextSummary, marker);
      } else onlyEvent(row, f);
    }
    assert.equal(f.run().inserted, 0);
    assert.equal(f.rows().length, 2);
    if (mode === 'missing') {
      f.summary(f.a);
      assert.equal(f.run().inserted, 0);
      assert.ok(f.rows().every(r => r.payload.blueprintConversationVerified && r.payload.verifiedWorkspaceHash === f.hash));
      f.summary(f.b);
      assert.equal(f.run().inserted, 0);
      for (const row of f.rows()) onlyEvent(row, f);
    }
  });
}

test('旧蓝图污染同事务清除，归属不明时保留原编号、已审状态和事件事实', t => {
  const f = fixture(t);
  const rows = [0, 1].map(processed => ({
    uid: 'prior-' + processed, conversationId: cid, signalType: 'degrade_event', target: 'missing_database',
    ts: now - 50 * 86400_000, workspaceHash: f.hash, processed, payload: {
      source: 'blueprint', category: 'missing_database', quote: '缺少数据库', contextSummary: marker,
      isChild: true, parentConversationId: parent, eventId: 'event-' + processed, verifiedWorkspaceHash: f.hash
    }
  }));
  assert.equal(insertFrictionSignals(rows, f).inserted, 2);
  const before = f.rows();
  f.db(db => db.exec("CREATE TRIGGER stop_cleanup BEFORE UPDATE ON friction_signals WHEN OLD.uid='prior-1' BEGIN SELECT RAISE(ABORT,'fixture'); END"));
  assert.equal(f.run().ok, false);
  assert.deepEqual(f.rows(), before);
  f.db(db => db.exec('DROP TRIGGER stop_cleanup'));
  assert.equal(f.run().inserted, 0);
  const after = f.rows();
  const facts = list => list.map(r => [r.id, r.uid, r.processed, r.ts, r.conversation_id, r.target, r.payload.eventId]);
  assert.deepEqual(facts(after), facts(before));
  for (const row of after) onlyEvent(row, f);
  f.summary(f.a);
  assert.equal(f.run().inserted, 0);
  assert.ok(f.rows().every(r => r.payload.blueprintConversationVerified));
  assert.deepEqual(facts(f.rows()), facts(before));
});
