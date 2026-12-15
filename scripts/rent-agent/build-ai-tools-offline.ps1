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
    [string]$ClaudeCliVersion = '',
    [string]$NpmRegistry = 'https://registry.npmjs.org',
    [ValidateSet('auto', 'direct', 'env')]
    [string]$ProxyMode = 'auto',
    [switch]$PrepOnly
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
$NpmRegistry = $NpmRegistry.Trim().TrimEnd('/')
if ($NpmRegistry -notmatch '^https://') { throw 'NpmRegistry 必须是 HTTPS 地址（例如 https://registry.npmjs.org）' }
# 网络路径：auto 会先实测 nodejs.org 直连是否可用；可用则忽略环境里的旧 HTTP(S)_PROXY，
# 否则回退到环境代理。-ProxyMode direct/env 可强制指定。
$script:UseDirect = $true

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
    Write-Host ('  - npm 缓存：@deepseek-ai/dsh@' + $DshVersion + '、@openai/codex@' + $(if ($CodexCliVersion) { $CodexCliVersion } else { 'latest' }) + '、@anthropic-ai/claude-code@' + $(if ($ClaudeCliVersion) { $ClaudeCliVersion } else { 'latest' }) + '（--os=darwin --cpu=' + $NodeArch + '，registry ' + $NpmRegistry + '；构建后会做一次 --offline 回放）')
    Write-Host ('  - 桌面 DMG：Codex' + $(if ($Arch -eq 'arm64') { '、DSH' } else { '' }) + '、Claude')
    Write-Host ('  - 网络路径：' + $ProxyMode + '（auto 会实测直连/环境代理；直连可用时忽略旧代理变量）')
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
# 必须先建出工作目录，再写空 npmrc；否则 WriteAllText 会在任何下载开始前直接抛
# DirectoryNotFoundException（DryRun 在更早处 exit，测不出来）。
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null
# 与 Mac 离线安装保持一致：npm 用空 userconfig（隔离构建机的 ~/.npmrc），避免
# legacy-peer-deps / omit / install-strategy 等配置导致“回放能过、Mac 缺包”。
$NpmUserConfig = Join-Path $WorkRoot 'offline-npmrc'
[System.IO.File]::WriteAllText($NpmUserConfig, '', $Utf8NoBom)
$StageRoot = Join-Path $WorkRoot 'stage'
$PayloadDir = Join-Path $StageRoot 'payload'
New-Item -ItemType Directory -Path $PayloadDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PayloadDir 'node') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PayloadDir 'desktop') -Force | Out-Null
if ($PrepOnly) {
    # 无网络回归检查：确认 WorkRoot 与空 npmrc 的创建顺序正确（P0 曾在此处失败）。
    if (-not (Test-Path -LiteralPath $NpmUserConfig)) { throw '准备失败：offline-npmrc 不存在' }
    Write-Host ('PREP_OK ' + $WorkRoot)
    $resolved = [System.IO.Path]::GetFullPath($WorkRoot)
    $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP)
    if (-not $KeepWork -and $resolved.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    exit 0
}

function Invoke-Download {
    param([string]$Url, [string]$Out, [string]$Label)
    if ($Url -notmatch '^https://') { throw ('拒绝非 HTTPS 地址: ' + $Url) }
    $parent = Split-Path -Parent $Out
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Write-Host ('  -> ' + $Label)
    # -C - 支持重跑时续传；--speed-time/--speed-limit 防止连接卡死后无限挂起。
    $curlArgs = @()
    if ($script:UseDirect) { $curlArgs += @('--noproxy', '*') }
    $curlArgs += @('-fL', '--proto', '=https', '--proto-redir', '=https', '--retry', '5', '--retry-delay', '3', '--connect-timeout', '20', '--speed-time', '30', '--speed-limit', '1024', '--max-time', '7200')
    & $CurlExe @curlArgs '-C' '-' '-o' $Out $Url
    $curlRc = $LASTEXITCODE
    if ($curlRc -eq 33) {
        # 服务器不支持 Range / 续传状态异常：删掉残缺文件，从 0 重下一次。
        Write-Host '  断点续传不被支持，删除残缺文件后重新下载...' -ForegroundColor Yellow
        Remove-Item -LiteralPath $Out -Force -ErrorAction SilentlyContinue
        & $CurlExe @curlArgs '-o' $Out $Url
        $curlRc = $LASTEXITCODE
    }
    if ($curlRc -ne 0) { throw ('下载失败（curl exit ' + $curlRc + '）: ' + $Label) }
    if (-not (Test-Path -LiteralPath $Out)) { throw ('下载结果不存在: ' + $Label) }
    $length = (Get-Item -LiteralPath $Out).Length
    if ($length -le 0) { throw ('下载结果为空: ' + $Label) }
    Write-Host ('     ' + [math]::Round($length / 1MB, 1) + ' MB')
}

function Get-RemoteText {
    param([string]$Url)
    if ($Url -notmatch '^https://') { throw ('拒绝非 HTTPS 地址: ' + $Url) }
    $tmp = Join-Path $WorkRoot ('remote-' + [Guid]::NewGuid().ToString('N') + '.txt')
    $textArgs = @()
    if ($script:UseDirect) { $textArgs += @('--noproxy', '*') }
    $textArgs += @('-fsSL', '--proto', '=https', '--proto-redir', '=https', '--retry', '5', '--retry-delay', '3', '--connect-timeout', '20')
    & $CurlExe @textArgs '-o' $tmp $Url
    if ($LASTEXITCODE -ne 0) { throw ('下载失败（curl exit ' + $LASTEXITCODE + '）: ' + $Url) }
    $text = [System.IO.File]::ReadAllText($tmp)
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    return $text
}

function Test-Https([string]$Url, [bool]$Direct) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $a = @('-sS', '-o', 'NUL', '-w', '%{http_code}', '--connect-timeout', '8', '--max-time', '20')
        if ($Direct) { $a += @('--noproxy', '*') }
        $a += $Url
        $code = & $CurlExe @a 2>$null
        $rc = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldEap
    }
    return ($rc -eq 0 -and ("$code").Trim() -match '^[23]')
}

function Resolve-NpmVersion {
    param([string]$Package)
    Write-Host ('  查询 npm 最新版本: ' + $Package)
    # Windows PowerShell 5.1 在 ErrorActionPreference=Stop 时，native stderr 一旦被重定向
    # （2>$null / 2>&1）就会变成 terminating error；npm 的 warning 也会触发。
    # 这里局部降级 EAP、合并 stderr，再只从输出里挑版本号，按退出码判失败。
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $raw = & $NpmExe view $Package version --json --registry $NpmRegistry --userconfig $NpmUserConfig 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldEap
    }
    if ($code -ne 0) { throw ('npm view 失败: ' + $Package + '（VPN/代理是否就绪？）') }
    $candidate = $null
    foreach ($line in @($raw)) {
        $text = (($line | Out-String).Trim()).Trim('"')
        if ($text -match '^[0-9][0-9A-Za-z._-]*$') { $candidate = $text }
    }
    if (-not $candidate) { throw ('npm 返回了非法版本号: ' + $Package + ' -> ' + (($raw | Out-String).Trim())) }
    return $candidate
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
    $text = [System.IO.File]::ReadAllText($Dest)
    if ($RemoteName -eq 'com.cathe.rentagent.tools.plist') {
        if (-not $text.TrimStart().StartsWith('<?xml')) { throw ('下载到的 plist 内容不像 plist（站点返回了错误页？）: ' + $url) }
    } elseif (-not $text.StartsWith('#!/bin/bash')) {
        throw ('下载到的脚本缺少 #!/bin/bash 首行（站点返回了错误页？）: ' + $url)
    }
    Write-Host ('     ' + $RemoteName + ' SHA-256 ' + (Get-FileSha256 $Dest))
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-UdifDmg([string]$Path) {
    # UDIF 的 512 字节尾块以 "koly" 开头；用来尽早发现代理/重定向返回的 HTML 错误页。
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
        try {
            if ($fs.Length -lt 512) { return $false }
            $fs.Seek(-512, [System.IO.SeekOrigin]::End) | Out-Null
            $sig = New-Object byte[] 4
            $got = 0
            while ($got -lt 4) {
                $n = $fs.Read($sig, $got, 4 - $got)
                if ($n -le 0) { return $false }
                $got += $n
            }
            return ($sig[0] -eq 0x6B -and $sig[1] -eq 0x6F -and $sig[2] -eq 0x6C -and $sig[3] -eq 0x79)
        } finally {
            $fs.Close()
        }
    } catch {
        return $false
    }
}

function ConvertTo-UnixExternalAttributes([int]$Mode) {
    $ext = [uint32]$Mode -shl 16
    return [BitConverter]::ToInt32([BitConverter]::GetBytes($ext), 0)
}

function Set-ZipUnixHost([string]$Path) {
    # .NET ZipArchive 只写 external attributes，不写 "version made by" 的 host=Unix；
    # macOS/BSD 解压器可能因此忽略 0755 位。这里直接改中央目录每条记录的高字节为 3（Unix）。
    # 按 EOCD（含 Zip64）解析中央目录，不扫描压缩数据，避免误改内容。
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite)
    try {
        $len = $fs.Length
        if ($len -lt 22) { throw 'zip 太小，无法解析中央目录' }
        $search = [int][Math]::Min(65557, $len)
        $tail = New-Object byte[] $search
        [void]$fs.Seek($len - $search, [System.IO.SeekOrigin]::Begin)
        $got = 0
        while ($got -lt $search) {
            $n = $fs.Read($tail, $got, $search - $got)
            if ($n -le 0) { throw '读取 zip 尾部失败' }
            $got += $n
        }
        $eocd = -1
        for ($i = $search - 22; $i -ge 0; $i--) {
            if ($tail[$i] -eq 0x50 -and $tail[$i + 1] -eq 0x4B -and $tail[$i + 2] -eq 0x05 -and $tail[$i + 3] -eq 0x06) {
                $commentLen = [BitConverter]::ToUInt16($tail, $i + 20)
                if ($i + 22 + $commentLen -eq $search) { $eocd = $i; break }
            }
        }
        if ($eocd -lt 0) { throw '找不到 zip EOCD' }
        $eocdAbs = $len - $search + $eocd
        $entryCount = [uint64][BitConverter]::ToUInt16($tail, $eocd + 10)
        $cdSize = [uint64][BitConverter]::ToUInt32($tail, $eocd + 12)
        $cdOffset = [uint64][BitConverter]::ToUInt32($tail, $eocd + 16)
        if ($entryCount -eq 65535 -or $cdSize -eq 4294967295 -or $cdOffset -eq 4294967295) {
            $locPos = $eocdAbs - 20
            if ($locPos -lt 0) { throw '找不到 Zip64 locator' }
            $loc = New-Object byte[] 20
            [void]$fs.Seek($locPos, [System.IO.SeekOrigin]::Begin)
            $got = 0
            while ($got -lt 20) {
                $n = $fs.Read($loc, $got, 20 - $got)
                if ($n -le 0) { throw '读取 Zip64 locator 失败' }
                $got += $n
            }
            if (-not ($loc[0] -eq 0x50 -and $loc[1] -eq 0x4B -and $loc[2] -eq 0x06 -and $loc[3] -eq 0x07)) { throw 'Zip64 locator 签名不对' }
            $z64Offset = [int64][BitConverter]::ToUInt64($loc, 8)
            $z64 = New-Object byte[] 56
            [void]$fs.Seek($z64Offset, [System.IO.SeekOrigin]::Begin)
            $got = 0
            while ($got -lt 56) {
                $n = $fs.Read($z64, $got, 56 - $got)
                if ($n -le 0) { throw '读取 Zip64 EOCD 失败' }
                $got += $n
            }
            if (-not ($z64[0] -eq 0x50 -and $z64[1] -eq 0x4B -and $z64[2] -eq 0x06 -and $z64[3] -eq 0x06)) { throw 'Zip64 EOCD 签名不对' }
            $entryCount = [BitConverter]::ToUInt64($z64, 32)
            $cdSize = [BitConverter]::ToUInt64($z64, 40)
            $cdOffset = [BitConverter]::ToUInt64($z64, 48)
        }
        $pos = [int64]$cdOffset
        $total = [int]$entryCount
        for ($n = 0; $n -lt $total; $n++) {
            if ($pos + 46 -gt $len) { throw '中央目录越界' }
            $hdr = New-Object byte[] 46
            [void]$fs.Seek($pos, [System.IO.SeekOrigin]::Begin)
            $got = 0
            while ($got -lt 46) {
                $r = $fs.Read($hdr, $got, 46 - $got)
                if ($r -le 0) { throw '读取中央目录记录失败' }
                $got += $r
            }
            if (-not ($hdr[0] -eq 0x50 -and $hdr[1] -eq 0x4B -and $hdr[2] -eq 0x01 -and $hdr[3] -eq 0x02)) { throw '中央目录记录签名不对' }
            $nameLen = [BitConverter]::ToUInt16($hdr, 28)
            $extraLen = [BitConverter]::ToUInt16($hdr, 30)
            $commentLen = [BitConverter]::ToUInt16($hdr, 32)
            # version made by 高字节 = host；3 = Unix
            [void]$fs.Seek($pos + 5, [System.IO.SeekOrigin]::Begin)
            $fs.WriteByte([byte]3)
            $pos = $pos + 46 + $nameLen + $extraLen + $commentLen
        }
        return $total
    } finally {
        $fs.Close()
    }
}

try {
    Write-Step '0/6 选择网络路径'
    $probeUrl = 'https://nodejs.org/dist/v' + $NodeVersion + '/SHASUMS256.txt'
    if ($ProxyMode -eq 'direct') {
        $script:UseDirect = $true
        Write-Host '  已指定 -ProxyMode direct'
    } elseif ($ProxyMode -eq 'env') {
        $script:UseDirect = $false
        Write-Host '  已指定 -ProxyMode env'
    } elseif (Test-Https -Url $probeUrl -Direct $true) {
        $script:UseDirect = $true
        Write-Host '  直连可用：使用直连，临时忽略环境里的 HTTP(S)_PROXY'
    } elseif (Test-Https -Url $probeUrl -Direct $false) {
        $script:UseDirect = $false
        Write-Host '  直连不可用：使用环境代理'
    } else {
        $script:UseDirect = $true
        Write-Host '  直连与环境代理探测都失败；先按直连继续尝试' -ForegroundColor Yellow
    }
    if ($script:UseDirect) {
        foreach ($k in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'npm_config_proxy', 'npm_config_https_proxy')) {
            Remove-Item -Path ("Env:\" + $k) -ErrorAction SilentlyContinue
        }
    } else {
        Write-Host '  使用环境代理（curl / npm 继承 HTTP(S)_PROXY）'
    }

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
        $dshOut = Join-Path $PayloadDir 'desktop\DSH-arm64.dmg'
        Invoke-Download -Url 'https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg' -Out $dshOut -Label 'DSH 桌面 DMG'
        if (-not (Test-UdifDmg $dshOut)) { throw 'DSH 桌面下载结果不是 UDIF DMG（可能是代理错误页）' }
        $hasDshDesktop = '1'
    }
    # 安装器按 uname -m 命名缓存文件：arm64 / x86_64（不是 x64）。这里必须与 install-ai-tools.sh 的
    # file_name（Codex-$ARCH.dmg）保持一致，否则 Intel Mac 离线安装找不到 Codex-x86_64.dmg。
    $dmgArch = if ($Arch -eq 'x64') { 'x86_64' } else { 'arm64' }
    $codexUrl = if ($Arch -eq 'arm64') { 'https://persistent.oaistatic.com/codex-app-prod/Codex.dmg' } else { 'https://persistent.oaistatic.com/codex-app-prod/Codex-latest-x64.dmg' }
    $codexOut = Join-Path $PayloadDir ('desktop\Codex-' + $dmgArch + '.dmg')
    Invoke-Download -Url $codexUrl -Out $codexOut -Label ('Codex 桌面 DMG (' + $Arch + ')')
    if (-not (Test-UdifDmg $codexOut)) { throw 'Codex 桌面下载结果不是 UDIF DMG（可能是代理错误页）' }
    $claudeOut = Join-Path $PayloadDir 'desktop\Claude-Desktop.dmg'
    try {
        Invoke-Download -Url 'https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect' -Out $claudeOut -Label 'Claude 桌面 DMG'
        if (-not (Test-UdifDmg $claudeOut)) { throw 'Claude 重定向下载结果不是 UDIF DMG' }
    } catch {
        Write-Host '  Claude 重定向下载失败/内容不是 DMG，尝试 RELEASES.json 解析...' -ForegroundColor Yellow
        if (Test-Path -LiteralPath $claudeOut) { Remove-Item -LiteralPath $claudeOut -Force -ErrorAction SilentlyContinue }
        $releases = Get-RemoteText -Url 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json'
        $m = [Regex]::Match($releases, '"url"\s*:\s*"([^"]+\.(?:dmg|zip))"')
        if (-not $m.Success) { throw '无法从 Claude RELEASES.json 解析桌面 DMG 地址' }
        $u = $m.Groups[1].Value
        if ($u.EndsWith('.zip')) { $u = $u.Substring(0, $u.Length - 4) + '.dmg' }
        if ($u -notmatch '^https://') { throw ('Claude 桌面地址不是 HTTPS: ' + $u) }
        Invoke-Download -Url $u -Out $claudeOut -Label 'Claude 桌面 DMG（RELEASES）'
        if (-not (Test-UdifDmg $claudeOut)) { throw 'Claude 桌面（RELEASES）下载结果不是 UDIF DMG' }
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
        '--registry', $NpmRegistry,
        '--userconfig', $NpmUserConfig,
        '--os=darwin',
        ('--cpu=' + $NodeArch),
        '--include=optional',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-package-lock',
        ('@deepseek-ai/dsh@' + $DshVersion),
        ('@openai/codex@' + $CodexCliVersion),
        ('@anthropic-ai/claude-code@' + $ClaudeCliVersion)
    )
    Write-Host '  正在用 npm 解析/下载完整依赖树（这一步最慢，可能需要几分钟）...'
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $NpmExe @npmArgs
        $npmRc = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldEap
    }
    if ($npmRc -ne 0) { throw ('npm 下载缓存失败（exit ' + $npmRc + '）；请检查 VPN/代理和 npm registry') }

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

    # 关键自检：用同一个缓存、在全新的 prefix 里 --offline 回放一次。这样 npm 缓存能否在
    # Mac 上离线安装会在 Windows 构建阶段就暴露；失败则不出 zip。
    Write-Host '  正在用 --offline 回放验证缓存（全新 prefix）...'
    $replayDir = Join-Path $WorkRoot 'npm-replay'
    New-Item -ItemType Directory -Path $replayDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $replayDir 'package.json'), '{"name":"ai-tools-offline-replay","version":"1.0.0","private":true}', $Utf8NoBom)
    $replayArgs = @(
        'install',
        '--prefix', $replayDir,
        '--cache', $cacheDir,
        '--registry', $NpmRegistry,
        '--userconfig', $NpmUserConfig,
        '--offline',
        '--os=darwin',
        ('--cpu=' + $NodeArch),
        '--include=optional',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-package-lock',
        ('@deepseek-ai/dsh@' + $DshVersion),
        ('@openai/codex@' + $CodexCliVersion),
        ('@anthropic-ai/claude-code@' + $ClaudeCliVersion)
    )
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $NpmExe @replayArgs
        $replayRc = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldEap
    }
    if ($replayRc -ne 0) { throw ('npm 离线回放失败（exit ' + $replayRc + '）：缓存不完整，不能用于 Mac 离线安装') }

    $replayNm = Join-Path $replayDir 'node_modules'
    $replayOpenai = @()
    $replayAnthropic = @()
    if (Test-Path -LiteralPath (Join-Path $replayNm '@openai')) { $replayOpenai = @(Get-ChildItem -LiteralPath (Join-Path $replayNm '@openai') -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | Select-Object -ExpandProperty Name) }
    if (Test-Path -LiteralPath (Join-Path $replayNm '@anthropic-ai')) { $replayAnthropic = @(Get-ChildItem -LiteralPath (Join-Path $replayNm '@anthropic-ai') -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | Select-Object -ExpandProperty Name) }
    if (-not (Test-Path -LiteralPath (Join-Path $replayNm '@deepseek-ai\dsh\package.json'))) { throw '离线回放后缺少 @deepseek-ai/dsh' }
    if ($replayOpenai.Count -eq 0) { throw '离线回放后缺少 Codex 的 macOS 平台包' }
    if ($replayAnthropic.Count -eq 0) { throw '离线回放后缺少 Claude Code 的 macOS 平台包' }
    $dshPlatform = @()
    foreach ($scope in @('@deepseek-ai', '@img', '@vscode', '@koromix')) {
        $scopeDir = Join-Path $replayNm $scope
        if (Test-Path -LiteralPath $scopeDir) {
            $dshPlatform += @(Get-ChildItem -LiteralPath $scopeDir -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | ForEach-Object { $scope + '/' + $_.Name })
        }
    }
    $dshPlatform += @(Get-ChildItem -LiteralPath $replayNm -Directory | Where-Object { $_.Name -like ('*darwin-' + $NodeArch + '*') } | ForEach-Object { $_.Name })
    if ($dshPlatform.Count -eq 0) { throw ('离线回放后没有找到 DSH 的 macOS 平台可选包（' + $NodeArch + '）；缓存可能不完整') }
    Write-Host ('  DSH 平台包: ' + ($dshPlatform -join ', '))
    $nodePty = @(Get-ChildItem -LiteralPath $replayNm -Recurse -Directory -Filter 'node-pty' -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($nodePty.Count -gt 0) {
        $ptyRoot = $nodePty[0].FullName
        $ptyNode = Join-Path $ptyRoot ('prebuilds\darwin-' + $NodeArch + '\pty.node')
        $ptyHelper = Join-Path $ptyRoot ('prebuilds\darwin-' + $NodeArch + '\spawn-helper')
        if (-not (Test-Path -LiteralPath $ptyNode) -or -not (Test-Path -LiteralPath $ptyHelper)) { throw '离线回放后 node-pty 缺少 macOS prebuild（pty.node / spawn-helper）' }
        Write-Host '  node-pty macOS prebuild: 存在（离线安装时会补 chmod +x spawn-helper）'
    } else {
        Write-Host '  提示：离线回放后未找到 node-pty，跳过分平台 prebuild 检查' -ForegroundColor Yellow
    }
    Remove-Item -LiteralPath $replayDir -Recurse -Force -ErrorAction SilentlyContinue

    $logsDir = Join-Path $cacheDir '_logs'
    if (Test-Path -LiteralPath $logsDir) { Remove-Item -LiteralPath $logsDir -Recurse -Force -ErrorAction SilentlyContinue }
    $npmCacheTar = Join-Path $PayloadDir 'npm-cache.tar.gz'
    & $TarExe -czf $npmCacheTar -C $PayloadDir 'npm-cache'
    if ($LASTEXITCODE -ne 0) { throw ('npm 缓存打包失败（tar exit ' + $LASTEXITCODE + '）') }
    Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $npmStage -Recurse -Force -ErrorAction SilentlyContinue

    Write-Step '5/6 写 manifest、SHA256SUMS 与说明'
    $npmCacheSha = Get-FileSha256 $npmCacheTar
    $bundleId = $Arch + '-' + $NodeVersion + '-' + $DshVersion + '-' + $CodexCliVersion + '-' + $ClaudeCliVersion + '-' + $npmCacheSha.Substring(0, 12)
    $builtAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $manifestLines = @(
        'FORMAT=1',
        ('ARCH=' + $Arch),
        ('NODE_VERSION=' + $NodeVersion),
        ('DSH_VERSION=' + $DshVersion),
        ('CODEX_CLI_VERSION=' + $CodexCliVersion),
        ('CLAUDE_CLI_VERSION=' + $ClaudeCliVersion),
        ('HAS_DSH_DESKTOP=' + $hasDshDesktop),
        ('NPM_REGISTRY=' + $NpmRegistry),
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
SHA-256：见 payload/SHA256SUMS（安装脚本启动时会自动校验；它只能防传输损坏/缺文件，
        不能证明包一定来自维护者——请另外核对构建者单独提供的 zip .sha256）
完整性：DMG 会做 codesign + Team ID 校验；CLI 的 npm 包使用 registry integrity 校验，
        没有额外的独立签名。zip 哈希写在构建机 zip 旁边的 ai-tools-offline-*.zip.sha256，
        不会自动进入 zip；请让构建者把该哈希单独发给你核对。

这个包把官方完整安装包和 npm 依赖缓存直接放在 payload/ 里，Mac 端安装时不联网下载。
CLI 用随包 npm 缓存离线安装（--offline --ignore-scripts，不执行第三方生命周期脚本；
唯一例外：Claude Code 包内 install.cjs 由安装器显式执行，只把 optionalDependencies 里的原生
二进制复制到 bin/claude.exe，不联网；node-pty 的 spawn-helper 由安装器补 chmod）；
桌面端用随包 DMG，安装前仍会做 codesign / Team ID 校验。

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
- 只有本次全部成功时，入口才会把 install-ai-tools.sh 复制到 ~/.rent-agent/ 并安装
  com.cathe.rentagent.tools LaunchAgent（以后每小时在线检查/补装；有缺项时会联网）。
  如果本次有失败项，入口不会装 LaunchAgent，也不会自动补装；请修好后重新双击本入口。
- 本包不包含租赁代理 rent-agent.sh 本身，也不包含任何账号登录态/API key。
- 安装脚本兼容 macOS 自带 bash 3.2：变量后接中文/全角标点一律写成 `${VAR}`、脚本强制 LF 换行；
  CLI 版本检测要求 `--version` 退出码 0、输出非空且不是 `Error:` / `not installed` 占位报错。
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
    try {
        $patched = Set-ZipUnixHost $zipPath
        Write-Host ('  已把 ' + $patched + ' 条 zip 记录的 host 标为 Unix（保留 0755 权限位）')
    } catch {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        throw ('zip Unix host 修补失败: ' + $_.Exception.Message)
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
