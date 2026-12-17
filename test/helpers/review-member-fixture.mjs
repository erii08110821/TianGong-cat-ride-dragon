// 按 AG 并发实测形态构造单个读者。创建回执、成员登记、读文件和回报缺一不可。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function attachReviewMember(env, parent, request, { active = false, wrote = false, noReply = false, foreign = false, path = 'src/e.mjs', id = parent + '-review', offset = 0 } = {}) {
  const args = request.tool_calls[0].args;
  const dir = join(env.appDataDir, 'brain', parent, '.system_generated', 'subagents');
  mkdirSync(dir, { recursive: true });
  env.addConv(id, { agentName: 'research', parentId: foreign ? 'other' : parent,
    status: active ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE' });
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ conversationId: id, spawnStepIndex: 4,
    subagentDescriptor: { role: args.Role, typeName: 'research' } }));
  const time = second => new Date(Date.parse('2026-12-10T01:00:00Z') + (offset + second) * 1000).toISOString();
  const action = (step, name, args) => ({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-tiered-high', status: 'DONE',
    step_index: step, created_at: time(step), tool_calls: [{ name, args }] });
  const reply = (step, content) => ({ type: 'GENERIC', status: 'DONE', step_index: step, content, created_at: time(step) });
  const entries = [action(3, 'read_file', { Path: path }), reply(4, 'Showing lines 1-2 of 2\n1: source\n2: more')];
  if (wrote) entries.push(action(5, 'edit_file', { Path: 'src/e.mjs' }), reply(6, 'Made 1 replacement'));
  if (!noReply) entries.push(action(7, 'send_message', { Recipient: parent, Message: '已核验边界与反例，没有发现阻断问题。' }), reply(8, 'Sent message.'));
  const logs = join(env.appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript_full.jsonl'), entries.map(x => JSON.stringify(x)).join('\n') + '\n');
  return [{ ...request, created_at: time(1) }, reply(request.step_index + 1, `Created the following subagent:\n${JSON.stringify({ conversationId: id }, null, 2)}\nThe subagent will send you a message when it has completed its task.`)];
}
