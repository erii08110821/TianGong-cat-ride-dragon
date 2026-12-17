import { isAbsolute, parse, resolve } from 'node:path';
import { normalizeWorkspaceRoot, workspaceHash } from './workspace-key.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { withEvolutionWriteTransaction } from './evolution-store.mjs';
import { syncEngineeringExclusions } from './engineering-experience.mjs';

// 只认本机显式登记的独立验收工作区。项目内文件、路径名称和模型文本都不能切换证据口径。
const PREFIX = 'verification_workspace:';
export const VERIFICATION_HASHES_SQL = `SELECT substr(key,${PREFIX.length + 1}) AS workspace_hash
  FROM schema_meta WHERE key GLOB '${PREFIX}*' AND length(key)=${PREFIX.length + 16}`;
// 已有的父子关系可证明无工作区子会话归属；明确属于其它工作区的记录不沿父链扩散。
// UNION 对循环和重复的边去重。外层显式限定 main，避免受扫描用同名 CTE 影响。
const CONVERSATIONS_SQL = `WITH RECURSIVE isolated(conversation_id) AS (
  SELECT conversation_id FROM main.memory_events WHERE conversation_id<>'' AND workspace_hash IN (${VERIFICATION_HASHES_SQL})
  UNION SELECT conversation_id FROM main.friction_signals WHERE conversation_id<>'' AND workspace_hash IN (${VERIFICATION_HASHES_SQL})
  UNION SELECT e.conversation_id FROM main.memory_events e JOIN isolated i ON e.parent_conversation_id=i.conversation_id
    WHERE e.is_subsession=1 AND e.workspace_hash='' AND e.conversation_id<>''
  UNION SELECT s.conversation_id FROM main.friction_signals s JOIN isolated i
    ON CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json,'$.parentConversationId') END=i.conversation_id
    WHERE s.workspace_hash='' AND s.conversation_id<>''
) SELECT conversation_id FROM isolated`;

// 全局送达可能没有工作区。会话已由其他记录确认时，不能再以空工作区参与学习。
export function verificationSql(alias = '') {
  const a = alias ? `${alias}.` : '';
  return `(${a}workspace_hash IN (${VERIFICATION_HASHES_SQL}) OR (${a}conversation_id<>'' AND
    ${a}conversation_id IN (${CONVERSATIONS_SQL})))`;
}

export function readVerificationScope(db) {
  const hashes = new Set(db.prepare(VERIFICATION_HASHES_SQL).all().map(r => r.workspace_hash));
  const conversations = new Set(hashes.size ? db.prepare(CONVERSATIONS_SQL).all().map(r => r.conversation_id) : []);
  return { hashes, conversations, excludes: (hash, cid = '') => hashes.has(hash) || conversations.has(cid) };
}

export function registerVerificationWorkspace(workspaceRoot, { dataDir, now = Date.now() } = {}) {
  try {
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) === parse(resolve(workspaceRoot)).root) throw new Error();
    requirePlainPath(workspaceRoot, { directory: true });
    const standalone = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: false });
    if (standalone !== normalizeWorkspaceRoot(workspaceRoot)) throw new Error();
    const hash = workspaceHash(workspaceRoot);
    const result = withEvolutionWriteTransaction(db => {
      const inserted = db.prepare('INSERT OR IGNORE INTO schema_meta(key,value) VALUES (?,?)').run(PREFIX + hash, String(now));
      // 先同步只含工作区摘要的排除名单，再提交登记；失败时宁可暂缓学习，也不能让前台漏排。
      syncEngineeringExclusions(db.prepare(VERIFICATION_HASHES_SQL).all().map(r => r.workspace_hash), dataDir);
      return { ok: true, workspaceHash: hash, registered: inserted.changes === 1 };
    }, { dataDir, now });
    return result.value || { ok: false, reason: result.reason };
  } catch { return { ok: false, reason: 'verification_workspace_unavailable' }; }
}
