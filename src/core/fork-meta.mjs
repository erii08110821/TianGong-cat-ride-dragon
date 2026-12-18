/**
 * 猫猫骑龙（TianGong-cat-ride-dragon）Fork 元信息与上游防覆盖校验常量
 * 零外部依赖，供 settings、updater、release-package、Sidecar 与 UI 共用
 */

export const FORK_ORIGIN = 'cat-ride-dragon';
export const FORK_SCHEMA_VERSION = 1;
export const FORK_REPOSITORY = 'erii08110821/TianGong-cat-ride-dragon';
export const FORK_REPOSITORY_URL = `https://github.com/${FORK_REPOSITORY}`;
export const UPSTREAM_REPOSITORY = 'jlxzl/TianGong';
export const UPSTREAM_REPOSITORY_URL = `https://github.com/${UPSTREAM_REPOSITORY}`;
export const UPSTREAM_BASE_VERSION = '1.0.1';

export const FORK_META = Object.freeze({
  forkOrigin: FORK_ORIGIN,
  forkSchemaVersion: FORK_SCHEMA_VERSION,
  repository: FORK_REPOSITORY,
  repositoryUrl: FORK_REPOSITORY_URL,
  upstreamRepo: UPSTREAM_REPOSITORY,
  upstreamRepository: UPSTREAM_REPOSITORY,
  upstreamRepositoryUrl: UPSTREAM_REPOSITORY_URL,
  upstreamBaseVersion: UPSTREAM_BASE_VERSION
});

/**
 * 判断仓库标识是否指向被拦截的上游原版仓库（防止静默热更新覆盖 Fork）
 */
export function isBlockedUpstreamRepo(repoSlug) {
  let clean = String(repoSlug || '').trim();
  if (!clean) return false;
  clean = clean
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  return clean.toLowerCase() === UPSTREAM_REPOSITORY.toLowerCase();
}
