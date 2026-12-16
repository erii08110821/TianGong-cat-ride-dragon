/**
 * 蓝图与接力共用的文件边界。展示字段可脱敏，阶段、波次和切片内部编号可等价映射。
 * 路径、命令、外部标识不可改写为占位值，命中时保留原件并交给调用方提示或放弃本次操作。
 */
import { lstatSync } from 'node:fs';
import { parseLosslessJson } from './checked-json.mjs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { detectCredentialLabel, redactCredentialsDeep } from './privacy-redact.mjs';
import { decodeUtf8Text } from './text-file-encoding.mjs';
import { isManagedHomePath } from './tiangong-home.mjs';

const LOCAL_IDS = new Set([
  'id', 'stageId', 'dependsOn', 'sliceId', 'phaseId', 'attemptId', 'contractId',
  'producesContracts', 'producerSliceId', 'requires', 'resources', 'holderId'
]);
const TARGET_FIELDS = new Set([
  'workspaceRoot', 'boardFile', 'charterFiles', 'sharedFiles', 'writeScopes', 'inputs', 'files', 'entryPoints',
  'verifyCmd', 'regressionCmd', 'owner', 'worker', 'plannedOwner', 'memberName', 'memberIdentity', 'requestId',
  'commitHash', 'baselineCommit', 'approvalHash', 'versionDigest', 'snapshotBefore', 'snapshotAfter',
  'inputDigest', 'outputDigest', 'receiptRef', 'capturedByRoot',
  'conversationId', 'conversationGroupId', 'activeConversationId', 'rootConversationId',
  'fromConversationId', 'toConversationId', 'model', 'tags'
]);

export function requirePlanTarget(value) {
  if (detectCredentialLabel(value)) throw new Error('执行路径、命令或外部标识包含疑似凭据，请先移除后重试');
  return value;
}

export function cleanPlanRecord(record) {
  const checked = redactCredentialsDeep(record);
  if (checked.failed) throw new Error('计划凭据检查失败，已保留原件');
  // 反向同步会保留蓝图的扩展字段。无法无损保留结构（如键冲突或超深）时禁止写回。
  function verify(before, after, field) {
    if (before === after) return after;
    if (typeof before === 'string' && typeof after === 'string') {
      if (LOCAL_IDS.has(field)) return safeSignalIdentifier(before);
      if (TARGET_FIELDS.has(field)) throw new Error('执行路径、命令或外部标识包含疑似凭据，请先移除后重试');
      return after;
    }
    if (!before || !after || typeof after !== 'object' || Object.keys(before).length !== Object.keys(after).length) {
      throw new Error('无法安全保留计划结构，已保留原件');
    }
    for (const [k, value] of Object.entries(before)) {
      if (!Object.hasOwn(after, k)) throw new Error('无法安全保留计划字段，已保留原件');
      after[k] = verify(value, after[k], Array.isArray(before) ? field : k);
    }
    return after;
  }
  return verify(record, checked.value, '');
}

function checkPlanPath(file, workspaceRoot) {
  const abs = requirePlanTarget(resolve(file));
  const dir = dirname(abs);
  const root = workspaceRoot || dirname(dir);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() || !isManagedHomePath(root, abs)) {
    throw new Error('计划文件路径含链接或不在工作区内，已保留原件');
  }
}

function readPlanText(file, workspaceRoot) {
  checkPlanPath(file, workspaceRoot);
  const bytes = readFileSyncWithRetry(file, { encoding: null });
  if (bytes === null) return null;
  const text = decodeUtf8Text(bytes);
  if (text === null) throw new Error('计划文件不是有效 UTF-8，已保留原件');
  return { text, bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf };
}

export function readPlanJson(file) {
  const input = readPlanText(file);
  return input ? parseLosslessJson(input.text) : null;
}

export function withPlanFileLock(file, callback, workspaceRoot) {
  checkPlanPath(file, workspaceRoot);
  return withFileLockSync(file + '.lock', () => {
    const old = readPlanText(file, workspaceRoot);
    if (old && /\.json$/i.test(file)) parseLosslessJson(old.text);
    const write = (value) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
      const formatted = old?.text.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text;
      checkPlanPath(file, workspaceRoot);
      atomicWriteFileSync(file, (old?.bom ? '\uFEFF' : '') + formatted);
    };
    return callback(write, old?.text);
  });
}
