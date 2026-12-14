/**
 * Windows 桌面版的 agentapi.bat 转发到 language_server.exe agentapi。
 * 直接传参数给官方程序，不经命令解释器，不从项目目录或 PATH 查找可执行文件。
 */
import { execFile } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { callLanguageServer } from './evolve-workspace.mjs';
import { requirePlainPath } from './secret-scan.mjs';

const execute = promisify(execFile);

function desktopAgentApi(env) {
  if (process.platform !== 'win32') return '';
  const roots = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Antigravity'),
    env.ProgramFiles && join(env.ProgramFiles, 'Antigravity')
  ];
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    try {
      const exe = join(root, 'resources', 'bin', 'language_server.exe');
      requirePlainPath(join(root, 'Antigravity.exe'));
      requirePlainPath(exe);
      return exe;
    } catch { /* 不执行缺失的安装或经链接指向别处的程序 */ }
  }
  return '';
}

// 仅供已经校验过的本机服务使用。用户项目、原始证据和宿主响应不进入错误消息。
export async function prepareEvolveAgentApi({ env, origin, token, model, projectId, fetchImpl, runAgentApi }) {
  const exe = runAgentApi ? '' : desktopAgentApi(env);
  if (!exe && !runAgentApi) return { issue: 'agentapi_unavailable' };
  // 明确核实所选模型，不能依赖客户端默认档位或缺失模型时的自动回落。
  const catalog = await callLanguageServer(origin, token, 'GetAvailableModels', {}, { fetchImpl });
  const models = catalog.json?.response?.models ?? catalog.json?.models;
  const entry = models && Object.hasOwn(models, model) && models[model];
  if (!catalog.ok || catalog.json?.error || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
      entry.available === false || entry.disabled === true || entry.isAvailable === false) {
    return { issue: 'agentapi_model_unconfirmed' };
  }

  const url = new URL(origin);
  const childEnv = {
    ANTIGRAVITY_LS_ADDRESS: url.protocol === 'https:' ? url.origin : url.host,
    ANTIGRAVITY_CSRF_TOKEN: token,
    ANTIGRAVITY_PROJECT_ID: projectId,
    NO_PROXY: 'localhost,127.0.0.1,::1'
  };
  for (const name of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP']) {
    if (env[name]) childEnv[name] = env[name];
  }
  return {
    async create({ title, prompt }) {
      const args = ['agentapi', 'new-conversation', '--model=' + model, '--title=' + title, prompt[0].text];
      try {
        const { stdout } = await (runAgentApi || execute)(exe, args, {
          cwd: dirname(exe), env: childEnv, shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 256 * 1024
        });
        const result = JSON.parse(stdout);
        const created = result?.response?.newConversation;
        if (!result?.error && created?.conversationId &&
            (created.projectId == null || created.projectId === projectId) &&
            (created.modelId == null || created.modelId === model)) {
          return { ok: true, json: { conversationId: created.conversationId } };
        }
      } catch { /* 即使超时也可能已启动。绝不回显命令行、stdout、stderr 或改走第二次创建。 */ }
      return { ok: false, issue: 'agentapi_unconfirmed' };
    }
  };
}
