param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\tiangong'),
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $SkipBuild) {
    Write-Host '[天工] 正在执行构建...'
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build 失败，退出码：$LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$files = @(
    @('README.md', 'README.md'),
    @('CHANGELOG.md', 'CHANGELOG.md'),
    @('assets\logo.svg', 'assets\logo.svg'),
    @('rules\AGENTS.md', 'rules\AGENTS.md'),
    @('skills\handoff\SKILL.md', 'skills\handoff\SKILL.md'),
    @('skills\flow-image\SKILL.md', 'skills\flow-image\SKILL.md'),
    @('skills\pause\SKILL.md', 'skills\pause\SKILL.md'),
    @('skills\resume\SKILL.md', 'skills\resume\SKILL.md'),
    @('skills\relay\SKILL.md', 'skills\relay\SKILL.md'),
    @('skills\review\SKILL.md', 'skills\review\SKILL.md'),
    @('skills\sculta-3d\SKILL.md', 'skills\sculta-3d\SKILL.md'),
    @('skills\swarm-playbook\SKILL.md', 'skills\swarm-playbook\SKILL.md'),
    @('skills\ui-craft\SKILL.md', 'skills\ui-craft\SKILL.md'),
    @('skills\ui-craft\references\lexicon.md', 'skills\ui-craft\references\lexicon.md'),
    @('skills\evolve\SKILL.md', 'skills\evolve\SKILL.md'),
    @('skills\ride-dragon\SKILL.md', 'skills\ride-dragon\SKILL.md'),
    @('dist\hook-dispatch.mjs', 'dist\hook-dispatch.mjs'),
    @('dist\mcp-server.mjs', 'dist\mcp-server.mjs'),
    @('dist\sidecar.mjs', 'dist\sidecar.mjs'),
    @('dist\relaunch-worker.mjs', 'dist\relaunch-worker.mjs'),
    @('dist\relay-cli.mjs', 'dist\relay-cli.mjs'),
    @('dist\blueprint-cli.mjs', 'dist\blueprint-cli.mjs'),
    @('dist\ui-audit-cli.mjs', 'dist\ui-audit-cli.mjs'),
    @('dist\hygiene-audit-cli.mjs', 'dist\hygiene-audit-cli.mjs'),
    @('dist\evolution-cli.mjs', 'dist\evolution-cli.mjs'),
    @('dist\catdragon-cli.mjs', 'dist\catdragon-cli.mjs'),
    @('sidecars\native-bridge\main.mjs', 'sidecars\native-bridge\main.mjs'),
    @('sidecars\native-bridge\relaunch-antigravity.cmd', 'sidecars\native-bridge\relaunch-antigravity.cmd'),
    @('hooks.json', 'hooks.json'),
    @('mcp_config.json', 'mcp_config.json'),
    @('sidecars\native-bridge\sidecar.json', 'sidecars\native-bridge\sidecar.json'),
    @('plugin.json', 'plugin.json')
)

# 部署前全量预检：缺任一文件则零写入中止
foreach ($pair in $files) {
    $src = Join-Path $RepoRoot $pair[0]
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
        throw "缺少部署文件：$src"
    }
}

Write-Host "[天工] 正在部署至 $TargetDir ..."
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'assets') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'dist') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'rules') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\handoff') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\flow-image') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\pause') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\resume') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\relay') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\review') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\sculta-3d') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\swarm-playbook') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\ui-craft') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\ui-craft\references') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\evolve') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\ride-dragon') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'sidecars\native-bridge') | Out-Null

# 清理遗留探针与已移除的旧版 MCP App HTML 产物（若存在）
foreach ($legacy in @('probe-hook.mjs', 'probe-mcp.mjs', 'dist\app.html')) {
    $legacyPath = Join-Path $TargetDir $legacy
    if (Test-Path -LiteralPath $legacyPath) {
        Remove-Item -Force -LiteralPath $legacyPath
    }
}

foreach ($pair in $files) {
    $src = Join-Path $RepoRoot $pair[0]
    $dst = Join-Path $TargetDir $pair[1]
    Copy-Item -Force -LiteralPath $src -Destination $dst
}

# 若当前环境存在运行中的 Antigravity Language Server，尝试热刷新 MCP 服务
if ($env:ANTIGRAVITY_CSRF_TOKEN) {
    $lsAddr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
    try {
        $headers = @{
            'Content-Type' = 'application/json'
            'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN
        }
        Invoke-RestMethod -Uri "http://$lsAddr/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
            -Method Post -Headers $headers -Body '{"serverName":"tiangong_tiangong"}' -TimeoutSec 5 | Out-Null
        Write-Host '[天工] 已通知 Antigravity 刷新 MCP 服务 tiangong_tiangong'
    } catch {
        Write-Warning "[天工] 刷新 MCP 服务失败（可稍后在 MCP 设置页手动刷新）：$($_.Exception.Message)"
    }
}

# 尝试优雅通知运行中的旧版天工 Sidecar 重启（有活跃开发服务时自动跳过，避免误杀）
$sidecarStopped = 0
$sidecarSkippedBusy = 0

try {
    $pluginDataDir = if (-not [string]::IsNullOrWhiteSpace($env:PLUGIN_DATA)) { $env:PLUGIN_DATA.Trim() } else { Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\tiangong' }
    $runtimeDir = Join-Path $pluginDataDir 'runtime'
    if (Test-Path -LiteralPath $runtimeDir -PathType Container) {
        $rtFiles = Get-ChildItem -LiteralPath $runtimeDir -Filter '*.json' -File -ErrorAction SilentlyContinue
        foreach ($rtFile in $rtFiles) {
            try {
                $rawText = [System.IO.File]::ReadAllText($rtFile.FullName, [System.Text.Encoding]::UTF8)
                $cleanText = $rawText -replace '^\uFEFF', ''
                if ([string]::IsNullOrWhiteSpace($cleanText)) { continue }
                $rec = $cleanText | ConvertFrom-Json
                if (-not ($rec -is [System.Management.Automation.PSCustomObject])) { continue }
                if (-not ($rec.id -is [string]) -or $rec.id -cne 'tiangong-bridge') { continue }

                $recPid = 0
                $recPort = 0
                if (-not ($rec.pid -is [int] -or $rec.pid -is [long])) { continue }
                if (-not [int]::TryParse([string]$rec.pid, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPid) -or $recPid -le 0) { continue }
                if (-not ($rec.port -is [int] -or $rec.port -is [long])) { continue }
                if (-not [int]::TryParse([string]$rec.port, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPort) -or $recPort -lt 1 -or $recPort -gt 65535) { continue }

                if (-not ($rec.token -is [string]) -or $rec.token -cnotmatch '\A[a-f0-9]{48}\z') { continue }
                $recToken = $rec.token

                $proc = Get-Process -Id $recPid -ErrorAction SilentlyContinue
                if ($null -eq $proc) { continue }

                $stopHeaders = @{
                    'Authorization' = "Bearer $recToken"
                    'Accept' = 'application/json'
                    'Content-Type' = 'application/json'
                }
                $stopUri = "http://127.0.0.1:$recPort/runtime/stop?onlyIfIdle=1"
                $stopRes = Invoke-RestMethod -Uri $stopUri -Method Post -Headers $stopHeaders -Body '{}' -TimeoutSec 3 -UseBasicParsing
                if ($stopRes -is [System.Management.Automation.PSCustomObject] -and $stopRes.skipped -ceq 'busy') {
                    $sidecarSkippedBusy += 1
                } elseif ($stopRes -is [System.Management.Automation.PSCustomObject] -and $stopRes.ok -eq $true -and $stopRes.stopping -eq $true) {
                    $sidecarStopped += 1
                }
            } catch {
                # Fail-Open：忽略离线、超时或损坏记录
            }
        }
    }
} catch {
    # Fail-Open：runtime 目录异常或权限错误绝不阻断安装
}

if ($sidecarSkippedBusy -gt 0) {
    Write-Host '[天工] 当前存在运行中的开发服务，已保留现有 Sidecar 进程；停止开发服务或重启 Antigravity 后新版 Sidecar 生效。'
} elseif ($sidecarStopped -gt 0) {
    Write-Host '[天工] 已通知旧版 Sidecar 退出，新版 Sidecar 将由 Antigravity 自动重启（或重启 Antigravity 后生效）。'
} else {
    Write-Host '[天工] 新版 Sidecar 将在 Antigravity 自动拉起或重启 Antigravity 后生效。'
}

Write-Host '[天工] 部署完成。'
