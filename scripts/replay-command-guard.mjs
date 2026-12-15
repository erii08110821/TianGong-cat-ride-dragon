/**
 * §13.8 离线回放。输入是已获授权的单文件旧库、原清单、配套会话副本、旧投影和七天完整投影。
 * node scripts/replay-command-guard.mjs --snapshot <db> --samples <json> --app-data-dir <dir>
 *   --pool <json> --full-pool <json> --out <新目录> [--current-pool <最近七天同结构投影>]
 * 新窗另需 index 对账：requests、matched 均等于命令数，unreadable、mismatched 均为零。
 * 另窗只核对现有认证是否仍保守，不替换冻结校准、放宽审批或将无样本当作零风险。
 * 窗口来自完整投影的 [start, end)，按动作时刻取连续 168 小时。只读；命令仅作字符串匹配。
 * 退出 0 表示原信号全部命中、warn 达标且和随代码的校准一致。deny 单独审计。
 * 退出 1 表示有差异或未达标，2 表示输入、取证或输出失败。任何退出码都不能更改线上校准。
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { GUARD_RULE_VERSION, learnGuardPatterns, matchGuardPatterns, normalizeGuardPatterns } from '../src/core/command-guard.mjs';
import { calibratedGuardPatterns, guardCalibration, guardGroupCalibration, verifyGuardReplay } from '../src/core/guard-calibration.mjs';
import { matchCommandPattern } from '../src/core/memory-delivery-format.mjs';
import { assertManagedFile } from '../src/core/tiangong-home.mjs';
import { parseLosslessJson } from '../src/core/checked-json.mjs';
import { isSafeConversationId } from '../src/core/insights-contract.mjs';
import { redactCredentialText } from '../src/core/privacy-redact.mjs';
import { computeErrorFingerprint, extractErrorFocusText, normalizeErrorText } from '../src/core/error-fingerprint.mjs';
import { extractCommandOutcome, extractToolCallsFromEntry, pendingToolBatch } from '../src/core/friction-collector.mjs';
import { deriveSignalCluster } from '../src/core/evolution-scan.mjs';

const WEEK = 7 * 86400000;
const REQUIRED_SIGNALS = 21; // §13.8 下限，禁止靠缩小清单达标。
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const positive = n => Number.isSafeInteger(n) && n > 0;
const time = e => e.ts ?? Date.parse(e.created_at || e.timestamp);
const unique = items => new Set(items).size;
class ReplayError extends Error {}
function check(ok, message) {
  if (!ok) throw new ReplayError(message);
}

// 上期三种实际发布的 T2 提醒，按原匹配器对同一份完整命令运行。旧版没有 T3。
const BASELINE = ['node -e :escaped_quote', 'python -c :escaped_quote', 'rg -n :escaped_quote'];
const baseline = command => BASELINE.some(pattern => matchCommandPattern(pattern, command));
const outcomeOf = r => r.exitCode === null ? 'unknown' : r.exitCode === 0 ? 'zero' : 'nonzero';
const diffOf = (before, after) => before ? after ? 'both' : 'removed' : after ? 'added' : 'neither';
function counts(rows, key) {
  const result = {};
  for (const r of rows) result[r[key]] = (result[r[key]] || 0) + 1;
  return result;
}

function validateProjection({ start, end, stats, calls }) {
  check(positive(start) && positive(end) && end - start === WEEK && Array.isArray(calls) && calls.length,
    '需要完整七天的非空 run_command 投影');
  const expected = { calls: calls.length, commands: calls.length, invalidTime: 0, malformed: 0, empty: 0,
    truncated: 0, unknownExit: 0, worker: 0, unknownWorker: 0, nonzero: 0, zero: 0 };
  const sessions = new Map();
  for (const r of calls) {
    check(positive(r.session) && positive(r.order) && positive(r.ts) && r.ts >= start && r.ts < end &&
      r.truncated === false && typeof r.command === 'string' && r.command.trim() &&
      (r.exitCode === null || Number.isSafeInteger(r.exitCode)) &&
      (r.worker === null || typeof r.worker === 'boolean') && typeof r.category === 'string',
    '投影含越界、截断、空命令或不合法的调用');
    const session = sessions.get(r.session);
    check(session ? session.worker === r.worker && r.order === session.order + 1 && r.ts >= session.ts : r.order === 1,
      '同一会话的调用顺序、角色或时间不一致');
    sessions.set(r.session, r);
    expected[r.exitCode === null ? 'unknownExit' : outcomeOf(r)]++;
    if (r.worker === true) expected.worker++;
    if (r.worker === null) expected.unknownWorker++;
  }
  check(stats && Object.entries(expected).every(([k, n]) => stats[k] === n) && stats.sessions === sessions.size &&
    positive(stats.dirs) && stats.full >= stats.sessions && stats.short === 0 &&
    Number.isSafeInteger(stats.missing) && stats.missing >= 0 && stats.dirs === stats.full + stats.missing,
  '来源清点或投影计数不符');
}

function metricsFor(rows) {
  function mode(key) {
    const hits = rows.filter(r => r[key]);
    const risk = hits.filter(r => r.risk).length;
    return { hits: hits.length, ...counts(hits, 'outcome'), risk, rate: rows.length ? risk / rows.length : null };
  }
  return { total: rows.length, ...counts(rows, 'outcome'), diff: counts(rows, 'diff'),
    baseline: mode('baseline'), baselineFirst: mode('baselineFirst'), warn: mode('warn'), deny: mode('deny') };
}

/** 纯重放。不按会话活跃度、成败或角色筛选，不将后验类别或退出码传给匹配器。 */
export function replayGuardCommands(projection, selected) {
  validateProjection(projection);
  const patterns = normalizeGuardPatterns(selected);
  check(patterns && patterns.length <= 30, '规则为空、过多或超出封闭语法');
  const seen = new Map();
  const oldSeen = new Set();
  const histogram = new Map();
  const ledger = projection.calls.map((r, i) => {
    const matched = matchGuardPatterns(patterns, r.command);
    const hit = matched.reduce((mask, p) => mask | (1 << patterns.indexOf(p)), 0);
    const prior = seen.get(r.session) || 0;
    const old = baseline(r.command);
    const baselineFirst = old && !oldSeen.has(r.session);
    if (old) oldSeen.add(r.session);
    const risk = !(r.exitCode > 0 && ['pwsh_parser_error', 'regex_parse_error'].includes(r.category));
    if (hit) {
      seen.set(r.session, prior | hit);
      const key = hit + '/' + prior;
      const group = histogram.get(key) || [hit, prior, 0, 0];
      group[2]++;
      if (risk) group[3]++;
      histogram.set(key, group);
    }
    return { ordinal: i + 1, session: r.session, order: r.order, worker: r.worker, hook: r.worker === false,
      outcome: outcomeOf(r), baseline: old, baselineFirst, matched, diff: diffOf(old, Boolean(hit)), warn: Boolean(hit && !prior),
      deny: Boolean(hit), risk };
  });
  const groups = [...histogram.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const summary = { version: GUARD_RULE_VERSION, total: ledger.length, patterns, groups };
  const metrics = metricsFor(ledger);
  const roles = { host: metricsFor(ledger.filter(r => r.hook)), worker: metricsFor(ledger.filter(r => r.worker)),
    unknown: metricsFor(ledger.filter(r => r.worker === null)) };
  return { summary, metrics, roles, ledger };
}

// 和生产位集独立，逐个子集从逐笔记录重新演算。仅在开发工具内枚举，避免线上钩子扫描历史。
function checkSubsets(patterns, ledger) {
  check(patterns.length <= 9, '模式集合过大，无法穷举认证');
  const pairs = { checked: 0, aboveLimit: 0, unsafeAllowed: 0, keptRestricted: 0 };
  const hits = ledger.filter(r => r.deny);
  const observed = new Set(hits.flatMap(r => r.matched));
  const result = { checked: 0, differences: [], warnAllowed: 0, denyAllowed: [], pairs,
    unobserved: patterns.filter(p => !observed.has(p)), unsafeAllowed: 0 };
  const previous = [];
  for (let mask = 1; mask < 2 ** patterns.length; mask++) {
    const selected = patterns.filter((p, i) => (1 << i) & mask);
    const groups = new Set();
    const firstRisk = new Set();
    let denyRisk = 0;
    for (const r of hits) {
      if (!r.matched.some(p => selected.includes(p))) continue;
      if (r.risk) {
        denyRisk++;
        if (!groups.has(r.session)) firstRisk.add(r.ordinal);
      }
      groups.add(r.session);
    }
    const warnRisk = firstRisk.size;
    const covered = selected.every(p => observed.has(p));
    const warn = covered && warnRisk * 100 <= ledger.length;
    const deny = covered && denyRisk === 0;
    result.checked++;
    if (warn) result.warnAllowed++;
    if (deny) result.denyAllowed.push(selected);
    const cal = guardCalibration(selected);
    if (!cal || cal.total !== ledger.length || cal.warnRisk !== warnRisk || cal.denyRisk !== denyRisk ||
        cal.warn !== warn || cal.deny !== deny) result.differences.push(selected);
    if ((cal?.warn && !warn) || (cal?.deny && !deny)) result.unsafeAllowed++;

    // 全局与项目各自有一次首拦额度；同一笔只计一次，不能把两者合成一个守卫。
    if (!covered) continue;
    const guard = { patterns: selected, mode: 'warn' };
    previous.push({ guard, firstRisk });
    for (const other of previous) {
      const total = new Set([...other.firstRisk, ...firstRisk]).size;
      const allowed = guardGroupCalibration([other.guard, guard])?.warn;
      pairs.checked++;
      if (total * 100 > ledger.length) {
        pairs.aboveLimit++;
        if (allowed) pairs.unsafeAllowed++;
      } else if (!allowed) pairs.keptRestricted++;
    }
  }
  return result;
}

/** 只读复核新窗。与原始请求逐个配对的取证由投影生成端完成，计数不全不予认证。 */
export function auditCurrentGuardWindow(projection) {
  const { index, calls, stats } = projection;
  check(Array.isArray(calls) && index?.requests === calls.length && index.matched === calls.length &&
    index.unreadable === 0 && index.mismatched === 0 && stats?.unknownWorker === 0, '新窗缺少完整的原始请求对账');
  const patterns = calibratedGuardPatterns();
  const { ledger, metrics, roles } = replayGuardCommands(projection, patterns);
  const subsets = checkSubsets(patterns, ledger);
  const covered = subsets.unobserved.length === 0;
  return { start: projection.start, end: projection.end, metrics, roles, subsets,
    warn: covered && metrics.warn.risk * 100 <= metrics.total,
    deny: covered && metrics.deny.risk === 0,
    conservative: covered && !subsets.unsafeAllowed && !subsets.pairs.unsafeAllowed };
}

function bytes(file) {
  const stat = assertManagedFile(parse(file).root, file);
  check(stat && stat.size > 0 && stat.size <= 128 * 1024 * 1024, '缺少输入文件或大小异常');
  const value = readFileSync(file);
  check(value.length === stat.size, '输入文件读取不完整');
  return value;
}

function offline(file, hashes, name, work) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    check(!lstatSync(file + suffix, { throwIfNoEntry: false }), '需要已离线整理的单文件快照');
  }
  const data = bytes(file);
  check(data[18] === 1 && data[19] === 1, '不支持 WAL 快照');
  hashes[name] = digest(data);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    return work(db);
  } finally {
    db.close();
    check(hashes[name] === digest(bytes(file)), '回放期间快照变化');
  }
}

function parseJson(file, hashes, name) {
  const input = bytes(file);
  hashes[name] = digest(input);
  return parseLosslessJson(decode(input));
}

// 短转录可能截去了命令正文，不拿前缀充当原命令。指纹、两项错误字段、时间和退出码均用来复核配对。
function evidenceMatches(text, row, original) {
  const plain = redactCredentialText(text);
  return computeErrorFingerprint(text) === row.fingerprint &&
    normalizeErrorText(plain) === original.normalizedError &&
    extractErrorFocusText(plain).replace(/\s+/g, ' ').trim().slice(0, 300) === original.errorSummary;
}

function readTranscript(dir, cid, hashes) {
  check(isSafeConversationId(cid), '会话编号不合法');
  const data = bytes(join(dir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl'));
  hashes.transcripts.push(digest(data));
  let batch = pendingToolBatch([]);
  const receipts = [];
  for (const line of decode(data).split('\n')) {
    if (!line.trim()) continue;
    const e = parseLosslessJson(line);
    const calls = extractToolCallsFromEntry(e);
    if (calls.length) batch = pendingToolBatch(calls.map(c => ({ ...c, ts: time(e) })));
    if (e.type !== 'GENERIC') continue;
    const call = batch.take(e);
    if (!call || (call.kind !== 'command' && call.toolName !== 'read_file')) continue;
    const content = typeof e.content === 'string' ? e.content : '';
    const code = /^(?:(?:Created At|Completed At):[^\r\n]*\r?\n\s*)*Command exited with code (\d+)\b/i.exec(content.trim());
    const { multilineText, cleanText, kind } = extractCommandOutcome(content);
    receipts.push({ tool: call.toolName, command: redactCredentialText(call.command), action: call.ts,
      ts: time(e), code: code ? Number(code[1]) : null, kind, multilineText, cleanText });
  }
  return receipts;
}

function recover(receipts, row, original) {
  const matches = receipts.filter(r => r.ts === row.ts && r.tool !== 'read_file' &&
    r.code === original.exitCode && evidenceMatches(r.multilineText, row, original));
  if (matches.length === 1) {
    const receipt = matches[0];
    if (receipt.tool === 'run_command') {
      check(receipt.code > 0, '普通命令没有非零回执');
      return { receipt, evidence: /\bENOENT\b/.test(receipt.multilineText) ? 'missing_file' : 'failed' };
    }
    check(/(?:^|_)run_checks$/.test(receipt.tool) && receipt.code === null && receipt.kind === 'fail' &&
      /\b(?:fail(?:ed)?\s+\(exit |exit code )[1-9]\d*\b/i.test(receipt.multilineText), '批量检查证据不全');
    return { receipt, evidence: 'batch_failure' };
  }
  // 历史采集器有时将随后 read_file 正文中的报错示例绑定到此前成功的命令。
  const commands = receipts.filter(r => r.tool === 'run_command' && r.command === original.command && r.ts < row.ts);
  check(!matches.length && commands.length === 1 && commands[0].code === 0 && original.errorSummary,
    '没有唯一的命令证据');
  const reads = receipts.filter(r => r.tool === 'read_file' && r.cleanText.includes(original.errorSummary));
  check(reads.length === 1 && reads[0].ts === row.ts &&
    evidenceMatches(reads[0].cleanText.slice(reads[0].cleanText.indexOf(original.errorSummary)), row, original),
  '无法复核历史误采');
  return { receipt: commands[0], evidence: 'read_noise' };
}

function originalSignals(args, hashes, projection) {
  const sample = parseJson(args.samples, hashes, 'samples');
  check(positive(sample.memory?.id) && Array.isArray(sample.events) && sample.total === sample.events.length &&
    sample.total > 0 && unique(sample.events.map(e => e.signalId)) === sample.total &&
    unique(sample.events.map(e => e.conversationId)) === sample.sessions &&
    unique(sample.events.filter(e => e.childSession).map(e => e.conversationId)) === sample.childSessions,
  '复发清单不完整或重复');
  const sources = new Map();
  const claimed = new Set();
  const directory = args['app-data-dir'];
  return offline(args.snapshot, hashes, 'snapshot', db =>
    offline(join(directory, 'conversation_summaries.db'), hashes, 'summaries', meta => {
      const memory = db.prepare("SELECT created_ms FROM project_memories WHERE id=? AND scope='global' AND status='active'")
        .get(sample.memory.id);
      check(memory && memory.created_ms === sample.memory.createdMs, '缺少对应的历史记忆');
      const signal = db.prepare("SELECT * FROM friction_signals WHERE id=? AND signal_type='cmd_fail'");
      const lookup = meta.prepare('SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id=?');
      return sample.events.map((event, i) => {
        const row = signal.get(event.signalId);
        const cid = event.conversationId;
        const session = lookup.get(cid);
        check(row && row.ts > memory.created_ms && row.ts === Date.parse(event.at) && row.conversation_id === cid &&
          row.workspace_hash === event.workspaceHash && deriveSignalCluster(row).category === event.category &&
          session && Boolean(session.parent_conversation_id) === event.childSession, '旧库与复发清单不符');
        const original = parseLosslessJson(row.payload_json);
        check(typeof original.command === 'string' && event.command === original.command.slice(0, 200),
          '清单与旧信号命令不符');
        if (!sources.has(cid)) sources.set(cid, readTranscript(directory, cid, hashes));
        const { receipt, evidence } = recover(sources.get(cid), row, original);
        check(!claimed.has(receipt) && positive(receipt.action) && receipt.action <= receipt.ts && receipt.command,
          '配对重复或动作时刻无效');
        claimed.add(receipt);
        const batch = evidence === 'batch_failure';
        const index = [];
        if (!batch) {
          projection.calls.forEach((c, j) => {
            if (c.ts === receipt.action && c.command === receipt.command && c.exitCode === receipt.code &&
                c.worker === event.childSession) index.push(j + 1);
          });
          check(index.length === 1, '完整投影未能唯一复核该次调用');
        }
        return { ordinal: i + 1, worker: event.childSession, batch, evidence, exitCode: receipt.code,
          call: index[0] ?? null, historicalBaseline: baseline(original.command),
          recovered: original.command !== receipt.command, command: receipt.command };
      });
    }));
}

// 较早的匿名投影用来审查覆盖差异。对时刻和命令按多重集核对，不能把相同的两次调用合成一次。
// 不用它给完整投影补成败标签，也不让旧投影的缺行或截断缩小正式分母。
function comparePool(pool, { start, end, calls }, patterns) {
  check(Array.isArray(pool.sessions) && pool.sessions.length &&
    unique(pool.sessions.map(s => s.conversationId)) === pool.sessions.length, '旧投影缺少会话或被重复导入');
  const buckets = new Map();
  const legacy = [];
  for (const s of pool.sessions) {
    for (const entry of s.entries) {
      const ts = time(entry);
      check(positive(ts), '旧投影缺少可信时间');
      if (ts < start || ts >= end) continue;
      for (const t of extractToolCallsFromEntry(entry)) {
        if (t.toolName !== 'run_command') continue;
        const row = { ordinal: legacy.length + 1, command: t.command, ts };
        legacy.push(row);
        if (!buckets.has(ts)) buckets.set(ts, []);
        buckets.get(ts).push(row);
      }
    }
  }
  const unmatched = [];
  calls.forEach((c, i) => {
    const candidates = buckets.get(c.ts);
    const same = candidates?.find(r => !r.full && r.command === c.command);
    if (same) same.full = i + 1;
    else unmatched.push(i + 1);
  });
  const oldTimes = new Map();
  for (const r of legacy) if (!r.full) oldTimes.set(r.ts, (oldTimes.get(r.ts) || 0) + 1);
  const extra = [];
  for (const index of unmatched) {
    const ts = calls[index - 1].ts;
    if (oldTimes.get(ts)) oldTimes.set(ts, oldTimes.get(ts) - 1);
    else extra.push(index);
  }
  check(legacy.length && ![...oldTimes.values()].some(Boolean), '完整投影缺少旧投影中已有的动作时刻或调用次数');
  return { unmatched, extra, rows: legacy.map(({ ordinal, command, full }) => ({
    ordinal, full: full ?? null, baseline: baseline(command), matched: matchGuardPatterns(patterns, command)
  })) };
}

function run() {
  const keys = ['snapshot', 'samples', 'app-data-dir', 'pool', 'full-pool', 'out'];
  const { values } = parseArgs({ options: Object.fromEntries([...keys, 'current-pool'].map(k => [k, { type: 'string' }])) });
  check(keys.every(k => values[k]?.trim()), '缺少离线回放参数');
  const args = Object.fromEntries(keys.map(k => [k, resolve(values[k])]));
  const hashes = { transcripts: [] };
  const current = values['current-pool'] === undefined ? null :
    auditCurrentGuardWindow(parseJson(resolve(values['current-pool']), hashes, 'current'));
  const projection = parseJson(args['full-pool'], hashes, 'projection');
  const signals = originalSignals(args, hashes, projection);
  const patterns = normalizeGuardPatterns([...new Set(signals.flatMap(r => learnGuardPatterns(r.command)))]);
  const { summary, metrics, roles, ledger } = replayGuardCommands(projection, patterns);
  const pool = comparePool(parseJson(args.pool, hashes, 'pool'), projection, patterns);
  const events = signals.map(({ command, ...r }) => {
    const matched = matchGuardPatterns(patterns, command);
    const old = baseline(command);
    const row = ledger[r.call - 1];
    return { ...r, baseline: old, matched, diff: diffOf(old, matched.length > 0),
      warn: row?.warn ?? null, risk: row?.risk ?? null, hook: !r.batch && !r.worker };
  });
  const coverage = events.filter(r => r.matched.length).length;
  const calibration = guardCalibration(patterns);
  const subsets = checkSubsets(patterns, ledger);
  const warn = metrics.warn.risk * 100 <= metrics.total;
  const deny = metrics.deny.hits > 0 && metrics.deny.risk === 0;
  const consistent = !subsets.differences.length && verifyGuardReplay(summary) && calibration?.warn === warn && calibration?.deny === deny &&
    calibration.warnRisk === metrics.warn.risk && calibration.denyRisk === metrics.deny.risk;
  const accepted = coverage >= REQUIRED_SIGNALS && coverage === events.length && warn && consistent &&
    !subsets.pairs.unsafeAllowed && (!current || current.warn && current.conservative);
  const report = {
    hashes, start: projection.start, end: projection.end, stats: projection.stats, current,
    source: { total: events.length, coverage, evidence: counts(events, 'evidence'),
      worker: events.filter(r => r.worker).length, availableHooks: events.filter(r => r.hook).length,
      historicalBaseline: events.filter(r => r.historicalBaseline).length,
      baseline: events.filter(r => r.baseline).length, recovered: events.filter(r => r.recovered).length },
    pool: { old: pool.rows.length, full: metrics.total, exact: metrics.total - pool.unmatched.length,
      sameTimeOnly: pool.unmatched.length - pool.extra.length, extra: pool.extra.length },
    summary, metrics, roles, calibration, subsets, consistent, warn, deny, accepted,
    individual: patterns.map(p => ({ pattern: p, calibration: guardCalibration([p]) }))
  };
  const root = args.out;
  check(!assertManagedFile(parse(root).root, root), '输出目录必须为新目录');
  mkdirSync(root, { mode: 0o700 });
  function save(file, value) {
    const path = join(root, file);
    check(!assertManagedFile(parse(path).root, path), '输出文件已存在');
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  save('events.json', events);
  save('calls.json', ledger);
  save('legacy.json', pool);
  save('differences.json', ledger.filter(r => r.diff === 'added' || r.diff === 'removed'));
  save('report.json', report);
  console.log(JSON.stringify({ source: report.source, pool: report.pool, metrics, consistent, warn, deny, accepted }));
  return accepted ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = run();
  } catch (error) {
    console.error(error instanceof ReplayError ? error.message : '离线回放失败，请检查副本、格式、路径和输出目录');
    process.exitCode = 2;
  }
}
