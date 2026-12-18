/**
 * 测试隔离预载：为当前测试进程指定临时天工目录，并开启「每个显式插件数据目录各带一个嵌套天工目录」隔离，
 * 保证单元测试绝不读写本机真实的 ~/.tiangong；同时把 Claude 配置目录（CLAUDE_CONFIG_DIR）指向一个不存在的临时路径，
 * 保证外部来源检测与检索不碰本机真实的 ~/.claude。npm test 通过 --import 挂载；涉及天工目录的测试文件首行也会显式导入。
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!globalThis.__tiangongTestHomeIsolated) {
  globalThis.__tiangongTestHomeIsolated = true;
  // Hosted runners can expose an 8.3 alias on Windows or /var on macOS.
  // Use the physical temporary root consistently across Git and child processes.
  const temporaryRoot = realpathSync.native(tmpdir());
  Object.assign(process.env, { TMP: temporaryRoot, TEMP: temporaryRoot, TMPDIR: temporaryRoot });
  const home = mkdtempSync(join(temporaryRoot, 'tg-test-home-'));
  // 未显式传 appDataDir 的宿主兜底也必须在本测试进程内。否则空回调可能扫描真实 AG 会话。
  const profile = join(home, 'profile');
  process.env.HOME = profile;
  process.env.USERPROFILE = profile;
  process.env.PLUGIN_DATA = join(profile, '.gemini', 'antigravity', 'plugin_data', 'tiangong');
  process.env.TIANGONG_HOME = home;
  process.env.TIANGONG_HOME_PER_DATA_DIR = '1';
  process.env.CLAUDE_CONFIG_DIR = join(home, 'no-claude-config');
  // 清除宿主终端环境里透传的当前会话与本地服务标识，防止单测隐式继承正在运行的主会话环境。
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  delete process.env.ANTIGRAVITY_PROJECT_ID;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.on('exit', () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败忽略
    }
  });
}
