<#
.SYNOPSIS
  在 Windows 上构建自包含的 AI 工具离线安装包（DSH / Codex / Claude，CLI + 桌面）。

.DESCRIPTION
  自动下载官方完整包（Node、npm 离线缓存、三个桌面 DMG），校验 Node SHA-256，
  打成 zip。Mac 端解压后双击 install-offline.command，不联网安装。
  需要本机有 node/npm、curl.exe、tar.exe；下载走系统代理/VPN。
  详细说明见 scripts/rent-agent/README.md 的「离线安装包」一节。

.PARAMETER Arch
  mac 目标架构：arm64（默认，Apple 芯片）或 x64（Intel）。

.PARAMETER OutputDir
  zip 输出目录；默认放到当前用户桌面下的「AI工具离线包」。

.PARAMETER DryRun
  只检查环境和版本参数，不下载、不打包。

.PARAMETER KeepWork
  成功后保留临时工作目录（排错用）。
#>
[CmdletBinding()]
param(
    [ValidateSet('arm64', 'x64')]
    [string]$Arch = 'arm64',
    [string]$OutputDir = '',
    [switch]$DryRun,
    [switch]$KeepWork,
    [string]$NodeVersion = '24.24.0',
    [string]$DshVersion = '0.3.0-rc.2',
    [string]$CodexCliVersion = '',
    [string]$ClaudeCliVersion = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$SiteBase = 'https://mycathe.com/rent/agent'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if ([string]::IsNullOrWhiteSpace($OutputDir)) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ([string]::IsNullOrWhiteSpace($desktop)) { $desktop = $ScriptRoot }
    $OutputDir = Join-Path $desktop 'AI工具离线包'
}
if ($Arch -eq 'arm64') { $NodeArch = 'arm64' } else { $NodeArch = 'x64' }

function Write-Step([string]$Text) {
    Write-Host ''
    Write-Host ("== " + $Text) -ForegroundColor Cyan
}

function Get-CommandPath([string]$Name) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}

$CurlExe = Get-CommandPath 'curl.exe'
if (-not $CurlExe) { $CurlExe = Get-CommandPath 'curl' }
$NpmExe = Get-CommandPath 'npm.cmd'
if (-not $NpmExe) { $NpmExe = Get-CommandPath 'npm' }
$TarExe = Get-CommandPath 'tar.exe'
if (-not $TarExe) { $TarExe = Get-CommandPath 'tar' }
$NodeExe = Get-CommandPath 'node.exe'
if (-not $NodeExe) { $NodeExe = Get-CommandPath 'node' }

if (-not $CurlExe) { throw '找不到 curl.exe；请确认 Windows 已安装 curl（Windows 10/11 自带）。' }
if (-not $NpmExe) { throw '找不到 npm.cmd；请先安装 Node.js（建议 24.x，npm 11.x）。' }
if (-not $TarExe) { throw '找不到 tar.exe；构建 npm 缓存压缩包需要它（Windows 10/11 自带）。' }
if (-not $NodeExe) { throw '找不到 node.exe；请先安装 Node.js。' }

$LocalInstall = Join-Path $ScriptRoot 'install-ai-tools.sh'
$LocalCommand = Join-Path $ScriptRoot 'install-ai-tools-offline.command'
$LocalPlist = Join-Path $ScriptRoot 'com.cathe.rentagent.tools.plist'

Write-Host ('目标架构: ' + $Arch + '（Node ' + $NodeArch + '）')
Write-Host ('输出目录: ' + $OutputDir)
Write-Host ('npm: ' + $NpmExe)
Write-Host ('curl: ' + $CurlExe)
Write-Host ('tar: ' + $TarExe)

if ($DryRun) {
    Write-Host ''
    Write-Host 'DryRun：不下载、不写 zip。正式运行时会执行：'
    Write-Host ('  - Node v' + $NodeVersion + '（' + $NodeArch + '）+ SHASUMS256 校验')
    Write-Host ('  - npm 缓存：@deepseek-ai/dsh@' + $DshVersion + '、@openai/codex@' + $(if ($CodexCliVersion) { $CodexCliVersion } else { 'latest' }) + '、@anthropic-ai/claude-code@' + $(if ($ClaudeCliVersion) { $ClaudeCliVersion } else { 'latest' }) + '（--os=darwin --cpu=' + $NodeArch + '）')
    Write-Host ('  - 桌面 DMG：Codex' + $(if ($Arch -eq 'arm64') { '、DSH' } else { '' }) + '、Claude')
    $srcNote = if (Test-Path -LiteralPath $LocalInstall) { '本地 scripts/rent-agent/' } else { $SiteBase }
    Write-Host ('  - 安装脚本来源: ' + $srcNote)
    Write-Host '  - 输出: ai-tools-offline-<arch>-<时间>.zip'
    exit 0
}

if ($CodexCliVersion -and $CodexCliVersion -notmatch '^[0-9A-Za-z._-]+$') { throw 'CodexCliVersion 不合法' }
if ($ClaudeCliVersion -and $ClaudeCliVersion -notmatch '^[0-9A-Za-z._-]+$') { throw 'ClaudeCliVersion 不合法' }
if ($DshVersion -notmatch '^[0-9A-Za-z._-]+$') { throw 'DshVersion 不合法' }
if ($NodeVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { throw 'NodeVersion 不合法' }

$WorkRoot = Join-Path $env:TEMP ('ai-tools-offline-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$StageRoot = Join-Path $WorkRoot 'stage'
$PayloadDir = Join-Path $StageRoot 'payload'
New-Item -ItemType Directory -Path $PayloadDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PayloadDir 'node') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PayloadDir 'desktop') -Force | Out-Null

function Invoke-Download {
    param([string]$Url, [string]$Out, [string]$Label)
    if ($Url -notmatch '^https://') { throw ('拒绝非 HTTPS 地址: ' + $Url) }
    $parent = Split-Path -Parent $Out
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Write-Host ('  -> ' + $Label)
    & $CurlExe -fL --retry 5 --retry-delay 3 --connect-timeout 20 -o $Out $Url
    if ($LASTEXITCODE -ne 0) { throw ('下载失败（curl exit ' + $LASTEXITCODE + '）: ' + $Label) }
    if (-not (Test-Path -LiteralPath $Out)) { throw ('下载结果不存在: ' + $Label) }
    $length = (Get-Item -LiteralPath $Out).Length
    if ($length -le 0) { throw ('下载结果为空: ' + $Label) }
    Write-Host ('     ' + [math]::Round($length / 1MB, 1) + ' MB')
}

function Get-RemoteText {
    param([string]$Url)
    if ($Url -notmatch '^https://') { throw ('拒绝非 HTTPS 地址: ' + $Url) }
    $tmp = Join-Path $WorkRoot ('remote-' + [Guid]::NewGuid().ToString('N') + '.txt')
    & $CurlExe -fsSL --retry 5 --retry-delay 3 --connect-timeout 20 -o $tmp $Url
    if ($LASTEXITCODE -ne 0) { throw ('下载失败（curl exit ' + $LASTEXITCODE + '）: ' + $Url) }
    $text = [System.IO.File]::ReadAllText($tmp)
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    return $text
}

function Resolve-NpmVersion {
    param([string]$Package)
    Write-Host ('  查询 npm 最新版本: ' + $Package)
    $out = & $NpmExe view $Package version --json 2>$null
    if ($LASTEXITCODE -ne 0) { throw ('npm view 失败: ' + $Package + '（VPN/代理是否就绪？）') }
    $text = (($out | Out-String).Trim()).Trim('"')
    if ($text -notmatch '^[0-9A-Za-z._-]+$') { throw ('npm 返回了非法版本号: ' + $Package + ' -> ' + $text) }
    return $text
}

function Copy-TextLf {
    param([string]$Source, [string]$Dest)
    if (-not (Test-Path -LiteralPath $Source)) { throw ('缺少文件: ' + $Source) }
    $text = [System.IO.File]::ReadAllText($Source)
    $text = $text.Replace("`r`n", "`n").Replace("`r", "`n")
    [System.IO.File]::WriteAllText($Dest, $text, $Utf8NoBom)
}

function Get-SourceFile {
    param([string]$LocalPath, [string]$RemoteName, [string]$Dest)
    if (Test-Path -LiteralPath $LocalPath) {
        Copy-TextLf -Source $LocalPath -Dest $Dest
        return
    }
    $url = $SiteBase + '/' + $RemoteName
    $tmp = Join-Path $WorkRoot ('source-' + $RemoteName)
    Invoke-Download -Url $url -Out $tmp -Label ('安装脚本/模板 ' + $RemoteName)
    Copy-TextLf -Source $tmp -Dest $Dest
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function ConvertTo-UnixExternalAttributes([int]$Mode) {
    $ext = [uint32]$Mode -shl 16
    return [BitConverter]::ToInt32([BitConverter]::GetBytes($ext), 0)
}

try {
    Write-Step '1/6 解析版本号'
    if (-not $CodexCliVersion) { $CodexCliVersion = Resolve-NpmVersion '@openai/codex' }
    if (-not $ClaudeCliVersion) { $ClaudeCliVersion = Resolve-NpmVersion '@anthropic-ai/claude-code' }
    Write-Host ('  DSH ' + $DshVersion + ' / Codex CLI ' + $CodexCliVersion + ' / Claude Code CLI ' + $ClaudeCliVersion)

    Write-Step '2/6 复制安装脚本与模板'
    Get-SourceFile -LocalPath $LocalInstall -RemoteName 'install-ai-tools.sh' -Dest (Join-Path $StageRoot 'install-ai-tools.sh')
    Get-SourceFile -LocalPath $LocalCommand -RemoteName 'install-ai-tools-offline.command' -Dest (Join-Path $StageRoot 'install-offline.command')
    Get-SourceFile -LocalPath $LocalPlist -RemoteName 'com.cathe.rentagent.tools.plist' -Dest (Join-Path $StageRoot 'com.cathe.rentagent.tools.plist')

    Write-Step '3/6 下载 Node 与桌面 DMG（官方完整包）'
    $nodeTarName = 'node-v' + $NodeVersion + '-darwin-' + $NodeArch + '.tar.gz'
    $nodeSumsUrl = 'https://nodejs.org/dist/v' + $NodeVersion + '/SHASUMS256.txt'
    $nodeSums = Get-RemoteText -Url $nodeSumsUrl
    $sumsPath = Join-Path $PayloadDir 'node\SHASUMS256.txt'
    [System.IO.File]::WriteAllText($sumsPath, $nodeSums.Replace("`r`n", "`n").Replace("`r", "`n"), $Utf8NoBom)
    $escaped = [Regex]::Escape($nodeTarName)
    $match = [Regex]::Match($nodeSums, '(?m)^([0-9a-fA-F]{64})\s+\*?' + $escaped + '\s*$')
    if (-not $match.Success) { throw ('Node SHASUMS256 中找不到 ' + $nodeTarName) }
    $nodeExpected = $match.Groups[1].Value.ToLowerInvariant()
    $nodeOut = Join-Path $PayloadDir ('node\' + $nodeTarName)
    Invoke-Download -Url ('https://nodejs.org/dist/v' + $NodeVersion + '/' + $nodeTarName) -Out $nodeOut -Label ('Node v' + $NodeVersion + ' ' + $NodeArch)
    $nodeActual = Get-FileSha256 $nodeOut
    if ($nodeActual -ne $nodeExpected) { throw ('Node SHA-256 不匹配：期望 ' + $nodeExpected + '，实际 ' + $nodeActual) }

    $hasDshDesktop = '0'
    if ($Arch -eq 'arm64') {
        Invoke-Download -Url 'https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg' -Out (Join-Path $PayloadDir 'desktop\DSH-arm64.dmg') -Label 'DSH 桌面 DMG'
        $hasDshDesktop = '1'
    }
    $codexUrl = if ($Arch -eq 'arm64') { 'https://persistent.oaistatic.com/codex-app-prod/Codex.dmg' } else { 'https://persistent.oaistatic.com/codex-app-prod/Codex-latest-x64.dmg' }
    Invoke-Download -Url $codexUrl -Out (Join-Path $PayloadDir ('desktop\Codex-' + $Arch + '.dmg')) -Label ('Codex 桌面 DMG (' + $Arch + ')')
    $claudeOut = Join-Path $PayloadDir 'desktop\Claude-Desktop.dmg'
    try {
        Invoke-Download -Url 'https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect' -Out $claudeOut -Label 'Claude 桌面 DMG'
    } catch {
        Write-Host '  Claude 重定向下载失败，尝试 RELEASES.json 解析...' -ForegroundColor Yellow
        if (Test-Path -LiteralPath $claudeOut) { Remove-Item -LiteralPath $claudeOut -Force -ErrorAction SilentlyContinue }
        $releases = Get-RemoteText -Url 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json'
        $m = [Regex]::Match($releases, '"url"\s*:\s*"([^"]+\.(?:dmg|zip))"')
        if (-not $m.Success) { throw '无法从 Claude RELEASES.json 解析桌面 DMG 地址' }
        $u = $m.Groups[1].Value
        if ($u.EndsWith('.zip')) { $u = $u.Substring(0, $u.Length - 4) + '.dmg' }
        if ($u -notmatch '^https://') { throw ('Claude 桌面地址不是 HTTPS: ' + $u) }
        Invoke-Download -Url $u -Out $claudeOut -Label 'Claude 桌面 DMG（RELEASES）'
    }

    Write-Step '4/6 下载 npm 离线缓存（含 macOS 平台包）'
    $cacheDir = Join-Path $PayloadDir 'npm-cache'
    $npmStage = Join-Path $WorkRoot 'npm-stage'
    New-Item -ItemType Directory -Path $npmStage -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $npmStage 'package.json'), '{"name":"ai-tools-offline-cache","version":"1.0.0","private":true}', $Utf8NoBom)
    $npmArgs = @(
        'install',
        '--prefix', $npmStage,
        '--cache', $cacheDir,
        '--os=darwin',
        ('--cpu=' + $NodeArch),
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-package-lock',
        ('@deepseek-ai/dsh@' + $DshVersion),
        ('@openai/codex@' + $CodexCliVersion),
        ('@anthropic-ai/claude-code@' + $ClaudeCliVersion)
    )
    Write-Host '  正在用 npm 解析/下载完整依赖树（这一步最慢，可能需要几分钟）...'
    & $NpmExe @npmArgs
    if ($LASTEXITCODE -ne 0) { throw ('npm 下载缓存失败（exit ' + $LASTEXITCODE + '）；请检查 VPN/代理和 npm registry') }

    $nm = Join-Path $npmStage 'node_modules'
    $openaiDir = Join-Path $nm '@openai'
    $anthropicDir = Join-Path $nm '@anthropic-ai'
    $dshPkg = Join-Path $nm '@deepseek-ai\dsh\package.json'
    if (-not (Test-Path -LiteralPath $dshPkg)) { throw 'npm 缓存里缺少 @deepseek-ai/dsh，构建中止' }
    $openaiPlatform = @()
    if (Test-Path -LiteralPath $openaiDir) { $openaiPlatform = @(Get-ChildItem -LiteralPath $openaiDir -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | Select-Object -ExpandProperty Name) }
    $anthropicPlatform = @()
    if (Test-Path -LiteralPath $anthropicDir) { $anthropicPlatform = @(Get-ChildItem -LiteralPath $anthropicDir -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | Select-Object -ExpandProperty Name) }
    if ($openaiPlatform.Count -eq 0) { throw ('npm 未解析到 Codex 的 macOS 平台包（' + $NodeArch + '）；--os/--cpu 可能没有生效') }
    if ($anthropicPlatform.Count -eq 0) { throw ('npm 未解析到 Claude Code 的 macOS 平台包（' + $NodeArch + '）；--os/--cpu 可能没有生效') }
    Write-Host ('  Codex 平台包: ' + ($openaiPlatform -join ', '))
    Write-Host ('  Claude 平台包: ' + ($anthropicPlatform -join ', '))

    $logsDir = Join-Path $cacheDir '_logs'
    if (Test-Path -LiteralPath $logsDir) { Remove-Item -LiteralPath $logsDir -Recurse -Force -ErrorAction SilentlyContinue }
    $npmCacheTar = Join-Path $PayloadDir 'npm-cache.tar.gz'
    & $TarExe -czf $npmCacheTar -C $PayloadDir 'npm-cache'
    if ($LASTEXITCODE -ne 0) { throw ('npm 缓存打包失败（tar exit ' + $LASTEXITCODE + '）') }
    Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $npmStage -Recurse -Force -ErrorAction SilentlyContinue

    Write-Step '5/6 写 manifest、SHA256SUMS 与说明'
    $bundleId = $Arch + '-' + $NodeVersion + '-' + $DshVersion + '-' + $CodexCliVersion + '-' + $ClaudeCliVersion
    $builtAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $manifestLines = @(
        'FORMAT=1',
        ('ARCH=' + $Arch),
        ('NODE_VERSION=' + $NodeVersion),
        ('DSH_VERSION=' + $DshVersion),
        ('CODEX_CLI_VERSION=' + $CodexCliVersion),
        ('CLAUDE_CLI_VERSION=' + $ClaudeCliVersion),
        ('HAS_DSH_DESKTOP=' + $hasDshDesktop),
        ('BUNDLE_ID=' + $bundleId),
        ('BUILT_AT=' + $builtAt)
    )
    [System.IO.File]::WriteAllText((Join-Path $PayloadDir 'manifest.env'), (($manifestLines -join "`n") + "`n"), $Utf8NoBom)

    $sumLines = New-Object System.Collections.Generic.List[string]
    $payloadFiles = Get-ChildItem -LiteralPath $PayloadDir -Recurse -File | Sort-Object FullName
    foreach ($f in $payloadFiles) {
        if ($f.Name -eq 'SHA256SUMS') { continue }
        $rel = $f.FullName.Substring($PayloadDir.Length + 1).Replace('\', '/')
        $sumLines.Add((Get-FileSha256 $f.FullName) + '  ' + $rel)
    }
    [System.IO.File]::WriteAllText((Join-Path $PayloadDir 'SHA256SUMS'), (($sumLines -join "`n") + "`n"), $Utf8NoBom)

    $readmePath = Join-Path $StageRoot 'README-OFFLINE.txt'
    $readme = @"
AI 工具离线安装包（DSH / Codex / Claude）
========================================
架构：$Arch
版本：Node $NodeVersion / DSH $DshVersion / Codex CLI $CodexCliVersion / Claude Code CLI $ClaudeCliVersion
构建时间：$builtAt
SHA-256：见 payload/SHA256SUMS（安装脚本启动时会自动校验）

这个包把官方完整安装包和 npm 依赖缓存直接放在 payload/ 里，Mac 端安装时不联网下载。
CLI 用随包 npm 缓存离线安装；桌面端用随包 DMG，安装前仍会做 codesign / Team ID 校验。

安装方法
--------
1. 把 zip 完整解压到一个文件夹（不要只拖出 .command；必须保留 payload/ 和同目录文件）。
2. 双击 install-offline.command。
   如果 macOS 提示无法打开：右键 → 打开；或打开终端执行：
     bash install-ai-tools.sh --offline --bundle payload --apply
3. 首次安装会占用数 GB 临时空间；装完日志在 ~/.rent-agent/ai-tools.log，
   失败诊断在 ~/.rent-agent/ai-tools-last-failure.log。

说明
----
- 已经存在的 CLI 或桌面应用不会重复安装/覆盖；本安装器只补缺失项。
- 安装器会尝试把 install-ai-tools.sh 复制到 ~/.rent-agent/，并安装
  com.cathe.rentagent.tools LaunchAgent，以便以后每小时检查/补装；如果没安装
  成功，不影响本次已装好的工具，可在终端手动执行上面的命令。
- 本包不包含租赁代理 rent-agent.sh 本身，也不包含任何账号登录态/API key。
- 双击入口本身未做 Apple 签名/公证；若被 Gatekeeper 拦住，按上面的右键/终端方式运行。
"@
    [System.IO.File]::WriteAllText($readmePath, ($readme.Replace("`r`n", "`n").Replace("`r", "`n") + "`n"), $Utf8NoBom)

    Write-Step '6/6 打包 zip'
    if (-not (Test-Path -LiteralPath $OutputDir)) { New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmm'
    $zipName = 'ai-tools-offline-' + $Arch + '-' + $stamp + '.zip'
    $zipPath = Join-Path $OutputDir $zipName
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $files = Get-ChildItem -LiteralPath $StageRoot -Recurse -File | Sort-Object FullName
        foreach ($f in $files) {
            $rel = $f.FullName.Substring($StageRoot.Length + 1).Replace('\', '/')
            $mode = 0x81A4
            if ($rel -eq 'install-offline.command' -or $rel -eq 'install-ai-tools.sh') { $mode = 0x81ED }
            $level = [System.IO.Compression.CompressionLevel]::Optimal
            if ($rel.EndsWith('.dmg') -or $rel.EndsWith('.tar.gz') -or $rel.EndsWith('.gz')) { $level = [System.IO.Compression.CompressionLevel]::NoCompression }
            $entry = $archive.CreateEntry($rel, $level)
            $entry.ExternalAttributes = ConvertTo-UnixExternalAttributes $mode
            $entry.LastWriteTime = [DateTimeOffset]::Now
            $in = [System.IO.File]::OpenRead($f.FullName)
            try {
                $out = $entry.Open()
                try { $in.CopyTo($out) } finally { $out.Dispose() }
            } finally { $in.Dispose() }
        }
    } finally {
        $archive.Dispose()
    }

    $zipHash = Get-FileSha256 $zipPath
    $zipSize = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 1)
    $shaFile = $zipPath + '.sha256'
    [System.IO.File]::WriteAllText($shaFile, ($zipHash + '  ' + $zipName + "`n"), $Utf8NoBom)
    Write-Host ''
    Write-Host ('完成: ' + $zipPath) -ForegroundColor Green
    Write-Host ('大小: ' + $zipSize + ' MB')
    Write-Host ('SHA-256: ' + $zipHash)
    Write-Host ('校验文件: ' + $shaFile)
    if (-not $KeepWork) {
        $resolved = [System.IO.Path]::GetFullPath($WorkRoot)
        $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP)
        if ($resolved.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    exit 0
} catch {
    Write-Host ''
    Write-Host ('构建失败: ' + $_.Exception.Message) -ForegroundColor Red
    Write-Host ('工作目录保留: ' + $WorkRoot)
    Write-Host '请检查 VPN/代理、网络和上方日志；修好后重新双击本脚本。'
    exit 1
}
