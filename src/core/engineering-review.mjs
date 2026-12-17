// 增量只裁剪本片的读回范围。检查点、当前独立成员和机检仍须重新核实，阶段审查不走此路径。
import { createHash } from 'node:crypto';
import { collectBlueprintGraph, evaluateCondition } from './blueprint-graph.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = /^[a-f0-9]{64}$/;

export function sliceNeedsFinal(phase, snapshot, checkpoint) {
  const files = snapshot.scopedFiles || [];
  return Boolean(phase.stages.review.requireCleanFinalAudit || checkpoint.repairs >= 2 || files.length > 35 ||
    files.reduce((n, f) => n + (snapshot.lineCounts?.[f] ?? 501), 0) > 500);
}

function requirements(phase, slice) {
  return [...new Set([...(slice.dependsOn || []).map(id => `accepted:${id}`), ...(slice.requires || []),
    ...(slice.kind === 'freeze' ? [] : phase.requires || [])])];
}

// 仅允许从完整验收过的首轮向下一候选复用，不串接多轮部分证明。持久化只留摘要和宿主身份散列。
export function reviewCandidate(bp, phase, slice, snapshot, checkpoint) {
  const detail = snapshot.review;
  if (bp.version !== 3 || !bp.orchestration || !detail?.complete || snapshot.isFullFallback ||
      !snapshot.scopedFiles.length || sliceNeedsFinal(phase, snapshot, checkpoint) ||
      checkpoint.digest !== snapshot.scopedDigest || !bp.approvalHash) return null;
  const graph = collectBlueprintGraph(bp);
  const versions = [];
  const upstream = new Set();
  for (const req of requirements(phase, slice)) {
    const condition = evaluateCondition(bp, graph, req);
    if (!condition.satisfied) return null;
    const id = req.slice(req.indexOf(':') + 1);
    if (req.startsWith('contract:')) {
      const record = bp.runtime.contracts[id];
      // 未纳入本片实际读入集合的阶段契约没有可对照的文件版本。
      if (!slice.requires?.includes(req) || !record?.files?.length || record.invalidated || !hash.test(record.versionDigest)) return null;
      if (record.producerSliceId) upstream.add(record.producerSliceId);
      versions.push([req, record.producerSliceId, record.versionDigest, record.files]);
    } else if (req.startsWith('landed:')) {
      const ev = bp.runtime.phaseEvidence[id];
      for (const sid of graph.phasesById.get(id).sliceIds) upstream.add(sid);
      versions.push([req, ev.digest, ev.receiptRef]);
    } else {
      upstream.add(id);
      versions.push([req, condition.outputDigest, bp.runtime.sliceEvidence[id].receiptRef]);
    }
  }
  if ([...upstream].some(id => !graph.slicesById.has(id))) return null;
  const context = digest([detail.context, versions, bp.envCheck, phase.stages.freeze?.versionDigest,
    phase.stages.review.note, phase.stages.verify?.mode, phase.stages.verify?.visualCheck]);
  const files = Object.fromEntries(snapshot.scopedFiles.map(name => [digest(name), detail.versions[name]]));
  return { context, files, upstream };
}

export function compareReview(candidate, previous, checkpoint, snapshot, bp, slice) {
  if (!candidate || !previous || checkpoint.repairs !== 1 || previous.checkpoint?.repairs !== 0 ||
      previous.checkpoint.digest === checkpoint.digest || !hash.test(previous.checkpoint.digest) ||
      !(previous.checkpoint.at <= previous.acceptedAt && previous.acceptedAt < checkpoint.at) ||
      previous.context !== candidate.context || !Array.isArray(previous.reviewers) || !previous.reviewers.length ||
      !Array.isArray(previous.authors) || !previous.authors.length ||
      previous.receiptRef !== digest([bp.id, slice.id, previous.checkpoint.digest, previous.authors, previous.reviewers, slice.verifyCmd]) ||
      !previous.files || Object.keys(previous.files).some(key => !Object.hasOwn(candidate.files, key))) return null;
  const required = [], reusable = [], priorFiles = [];
  for (const name of snapshot.scopedFiles) {
    const key = digest(name);
    if (Object.hasOwn(previous.files, key)) priorFiles.push(name);
    if (!hash.test(candidate.files[key])) return null;
    (previous.files[key] === candidate.files[key] ? reusable : required).push(name);
  }
  if (!required.length || !reusable.length) return null;
  return { previous, priorFiles, required, reusable };
}

// 文件名和标识也可能夹带指令、路径或凭据。提示只允许普通相对片段，不插入命令、报文和异常原文。
function displayName(value) {
  if (typeof value !== 'string' || value.length > 160 || !/^[\p{L}\p{N}._ /-]+$/u.test(value) ||
      value.split('/').some(p => !p || p === '.' || p === '..') || detectCredentialLabel(value)) return '〔已隐藏〕';
  return value;
}

const preview = list => list.slice(0, 5).join('、') + (list.length > 5 ? `等 ${list.length} 项` : '');

export function describeReview(phase, slice, snapshot, checkpoint, plan) {
  const final = checkpoint && sliceNeedsFinal(phase, snapshot, checkpoint);
  const stale = !snapshot.ok || !checkpoint || checkpoint.digest !== snapshot.scopedDigest;
  const dependencies = [...(snapshot.review?.dependencies || []).map(displayName),
    ...requirements(phase, slice).map(req => {
      const [kind, id] = req.split(':');
      return ['contract', 'landed', 'accepted'].includes(kind) ? `${kind}:${displayName(id)}` : '〔已隐藏〕';
    })];
  const item = {
    phaseId: displayName(phase.id), sliceId: displayName(slice.id), mode: plan ? 'incremental' : 'full',
    required: (plan?.required || snapshot.scopedFiles || []).map(displayName), dependencies,
    reusable: (plan?.reusable || []).map(displayName),
    ...(plan ? { evidence: plan.previous.receiptRef } : {})
  };
  const action = stale ? '重新交回并完整审查' : final ? '完整初审及全新独立终审' : plan ? '增量独立复核' : '完整独立审查';
  const line = `- ${item.sliceId} ${action}：${preview(item.required) || '待核实范围'}` +
    (dependencies.length ? `；核对依赖 ${preview(dependencies)}` : '') +
    (plan ? `；可复用已审 ${preview(item.reusable)}（${item.evidence.slice(0, 12)}）；新成员读回，主规划重跑机检` : '');
  return { item, line };
}
