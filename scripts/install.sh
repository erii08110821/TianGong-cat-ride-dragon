#!/usr/bin/env bash
set -euo pipefail

# 天工（TianGong）macOS / Linux 安装与部署脚本
# 用法：bash scripts/install.sh [--target-dir <dir>] [--skip-build]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TARGET_DIR="${HOME}/.gemini/config/plugins/tiangong"
SKIP_BUILD=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target-dir)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "[天工] 错误：--target-dir 缺少目录参数" >&2
        exit 1
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --target-dir=*)
      TARGET_DIR="${1#--target-dir=}"
      if [ -z "${TARGET_DIR}" ]; then
        echo "[天工] 错误：--target-dir 不能为空" >&2
        exit 1
      fi
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      echo "用法：$0 [--target-dir <dir>] [--skip-build]"
      exit 0
      ;;
    *)
      echo "[天工] 错误：未知参数 $1" >&2
      exit 1
      ;;
  esac
done

if [ "${SKIP_BUILD}" -eq 0 ]; then
  echo "[天工] 正在执行构建..."
  (cd "${REPO_ROOT}" && npm run build)
fi

DEPLOY_FILES=(
  "plugin.json"
  "hooks.json"
  "mcp_config.json"
  "README.md"
  "CHANGELOG.md"
  "assets/logo.svg"
  "rules/AGENTS.md"
  "skills/handoff/SKILL.md"
  "skills/flow-image/SKILL.md"
  "skills/pause/SKILL.md"
  "skills/resume/SKILL.md"
  "skills/relay/SKILL.md"
  "skills/review/SKILL.md"
  "skills/sculta-3d/SKILL.md"
  "skills/swarm-playbook/SKILL.md"
  "skills/ui-craft/SKILL.md"
  "skills/ui-craft/references/lexicon.md"
  "skills/evolve/SKILL.md"
  "skills/ride-dragon/SKILL.md"
  "dist/hook-dispatch.mjs"
  "dist/mcp-server.mjs"
  "dist/sidecar.mjs"
  "dist/relaunch-worker.mjs"
  "dist/relay-cli.mjs"
  "dist/blueprint-cli.mjs"
  "dist/ui-audit-cli.mjs"
  "dist/hygiene-audit-cli.mjs"
  "dist/evolution-cli.mjs"
  "dist/catdragon-cli.mjs"
  "sidecars/native-bridge/sidecar.json"
  "sidecars/native-bridge/main.mjs"
  "sidecars/native-bridge/relaunch-antigravity.cmd"
)

# 部署前全量预检：缺任一文件则零写入中止
for rel in "${DEPLOY_FILES[@]}"; do
  src="${REPO_ROOT}/${rel}"
  if [ ! -f "${src}" ]; then
    echo "[天工] 错误：缺少部署文件 ${src}" >&2
    exit 1
  fi
done

echo "[天工] 正在部署至 ${TARGET_DIR} ..."
mkdir -p "${TARGET_DIR}"
mkdir -p "${TARGET_DIR}/skills/ride-dragon"

# 清理遗留探针与已移除的旧版 MCP App HTML 产物（若存在）
for legacy in "probe-hook.mjs" "probe-mcp.mjs" "dist/app.html"; do
  legacy_path="${TARGET_DIR}/${legacy}"
  if [ -e "${legacy_path}" ] || [ -L "${legacy_path}" ]; then
    rm -f "${legacy_path}"
  fi
done

for rel in "${DEPLOY_FILES[@]}"; do
  src="${REPO_ROOT}/${rel}"
  dst="${TARGET_DIR}/${rel}"
  mkdir -p "$(dirname "${dst}")"
  cp -f "${src}" "${dst}"
done

# 若当前环境存在运行中的 Antigravity Language Server，尝试热刷新 MCP 服务（Fail-Open）
if [ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ] && command -v curl >/dev/null 2>&1; then
  LS_ADDR="${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}"
  if curl -fsS -m 5 -X POST \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName":"tiangong_tiangong"}' \
    "http://${LS_ADDR}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1; then
    echo "[天工] 已通知 Antigravity 刷新 MCP 服务 tiangong_tiangong"
  else
    echo "[天工] 提示：刷新 MCP 服务失败（可稍后在 MCP 设置页手动刷新）" >&2
  fi
fi

# 尝试优雅通知运行中的空闲天工 Sidecar 退出（有活跃开发服务时自动跳过，全部 Fail-Open）
SIDECAR_STOP_STATUS="NONE"
if command -v node >/dev/null 2>&1; then
  SIDECAR_STOP_STATUS="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const os = require("node:os");
    const http = require("node:http");

    async function main() {
      let stopped = 0;
      let skippedBusy = 0;
      try {
        const rawData = String(process.env.PLUGIN_DATA || "").trim();
        const dataDir = rawData || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "tiangong");
        const runtimeDir = path.join(dataDir, "runtime");
        if (!fs.existsSync(runtimeDir)) {
          process.stdout.write("NONE");
          return;
        }
        const entries = fs.readdirSync(runtimeDir).filter((f) => f.endsWith(".json"));
        for (const name of entries) {
          try {
            const rawText = fs.readFileSync(path.join(runtimeDir, name), "utf8").replace(/^\uFEFF/, "");
            if (!rawText.trim()) continue;
            const rec = JSON.parse(rawText);
            if (!rec || typeof rec !== "object" || rec.id !== "tiangong-bridge") continue;
            if (!Number.isInteger(rec.pid) || rec.pid <= 0) continue;
            if (!Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) continue;
            if (typeof rec.token !== "string" || !/^[a-f0-9]{48}$/.test(rec.token)) continue;
            try {
              process.kill(rec.pid, 0);
            } catch {
              continue;
            }
            const res = await new Promise((resolve) => {
              const req = http.request(
                {
                  hostname: "127.0.0.1",
                  port: rec.port,
                  path: "/runtime/stop?onlyIfIdle=1",
                  method: "POST",
                  headers: {
                    Authorization: "Bearer " + rec.token,
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "Content-Length": "2"
                  },
                  timeout: 3000
                },
                (resp) => {
                  let body = "";
                  resp.on("data", (chunk) => { body += chunk; });
                  resp.on("end", () => {
                    try {
                      resolve(JSON.parse(body));
                    } catch {
                      resolve(null);
                    }
                  });
                }
              );
              req.on("timeout", () => { req.destroy(); resolve(null); });
              req.on("error", () => resolve(null));
              req.write("{}");
              req.end();
            });
            if (res && res.skipped === "busy") {
              skippedBusy += 1;
            } else if (res && res.ok === true && res.stopping === true) {
              stopped += 1;
            }
          } catch {
            // Fail-Open：忽略单条异常记录
          }
        }
      } catch {
        // Fail-Open：忽略 runtime 目录读取异常
      }
      if (skippedBusy > 0) process.stdout.write("BUSY");
      else if (stopped > 0) process.stdout.write("STOPPED");
      else process.stdout.write("NONE");
    }

    main().catch(() => process.stdout.write("NONE"));
  ' 2>/dev/null || echo "NONE")"
fi

case "${SIDECAR_STOP_STATUS}" in
  BUSY)
    echo "[天工] 当前存在运行中的开发服务，已保留现有 Sidecar 进程；停止开发服务或重启 Antigravity 后新版 Sidecar 生效。"
    ;;
  STOPPED)
    echo "[天工] 已通知旧版 Sidecar 退出，新版 Sidecar 将由 Antigravity 自动重启（或重启 Antigravity 后生效）。"
    ;;
  *)
    echo "[天工] 新版 Sidecar 将在 Antigravity 自动拉起或重启 Antigravity 后生效。"
    ;;
esac

echo "[天工] 部署完成。"
