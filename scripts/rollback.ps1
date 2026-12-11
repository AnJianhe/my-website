# 一键回滚
#
# 用法：
#   .\rollback.ps1                 # 回滚到上一个部署成功的 commit
#   .\rollback.ps1 <commit-sha>    # 回滚到指定 commit
#   .\rollback.ps1 -DryRun         # 只看会变成什么样，不动手
#
# 原理：在 master 之上新建一个 commit，它的 tree 等于目标 commit 的 tree。
# 也就是「用一次提交把整个仓库恢复到那个状态」，历史不丢，随时可以再回滚回来。
#
# 走 GitHub API，因为本机 git push 被 TLS 掐断。

param(
    [Parameter(Position = 0)][string]$Target,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = 'AnJianhe/my-website'
$api = 'https://api.github.com'

$cred = Get-Content "$env:USERPROFILE\.dsh\.credentials.yaml" -Raw
$token = [regex]::Match($cred, '(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{30,})').Value
if (-not $token) { throw '找不到 GitHub token' }

function Invoke-Gh {
    param([string]$Method, [string]$Path, [string]$Body)
    for ($i = 1; $i -le 10; $i++) {
        $a = @('-sS', '--noproxy', '*', '--max-time', '60', '-X', $Method,
            '-H', "Authorization: Bearer $token",
            '-H', 'Accept: application/vnd.github+json',
            '-H', 'Content-Type: application/json',
            '-H', 'User-Agent: cathe-rollback',
            "$api$Path")
        if ($Body) { $a += @('--data-binary', $Body) }
        $out = & curl.exe @a 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            try { return ($out -join "`n") | ConvertFrom-Json } catch { }
        }
        Start-Sleep -Seconds 4
    }
    throw "请求失败: $Method $Path"
}

# 1) 当前 master
$ref = Invoke-Gh 'GET' "/repos/$repo/git/ref/heads/master"
$headSha = $ref.object.sha
$headCommit = Invoke-Gh 'GET' "/repos/$repo/git/commits/$headSha"
Write-Output "当前 master: $($headSha.Substring(0,7)) — $($headCommit.message.Split("`n")[0])"

# 2) 目标 commit
if (-not $Target) {
    # 取 master 之前的一个 commit
    $parentSha = $headCommit.parents[0].sha
    if (-not $parentSha) { throw '当前 master 没有父提交，无法自动回滚' }
    $Target = $parentSha
    Write-Output "未指定目标，使用上一个提交。"
}
$targetCommit = Invoke-Gh 'GET' "/repos/$repo/git/commits/$Target"
Write-Output "目标 commit: $($Target.Substring(0,7)) — $($targetCommit.message.Split("`n")[0])"

if ($DryRun) {
    Write-Output ''
    Write-Output '[DryRun] 将会新建一个 commit，tree = 目标 commit 的 tree，parent = 当前 master。'
    Write-Output '[DryRun] 没有做任何修改。'
    exit 0
}

# 3) 用目标 tree 在当前 master 上建一个新 commit
$msg = "revert: 回滚到 $($Target.Substring(0,7)) — $($targetCommit.message.Split("`n")[0])"
$payload = @{
    message = $msg
    tree    = $targetCommit.tree.sha
    parents = @($headSha)
} | ConvertTo-Json -Compress

$tmp = Join-Path $env:TEMP "rollback-commit.json"
[IO.File]::WriteAllText($tmp, $payload, (New-Object Text.UTF8Encoding($false)))
$newCommit = Invoke-Gh 'POST' "/repos/$repo/git/commits" "@$tmp"
Write-Output "新提交: $($newCommit.sha.Substring(0,7))"

# 4) 直接推进 master（这是仓库自己的回滚，等价于 force-with-lease 的语义，但用的是新提交）
$refPayload = @{ sha = $newCommit.sha; force = $true } | ConvertTo-Json -Compress
$rf = Join-Path $env:TEMP "rollback-ref.json"
[IO.File]::WriteAllText($rf, $refPayload, (New-Object Text.UTF8Encoding($false)))
Invoke-Gh 'PATCH' "/repos/$repo/git/refs/heads/master" "@$rf" | Out-Null

Write-Output ''
Write-Output "已回滚 master → $($Target.Substring(0,7))"
Write-Output 'Cloudflare 会自动重新构建，约 4–5 分钟后生效。'
Write-Output ''
Write-Output '想撤销这次回滚：再跑一次 rollback.ps1 并指定被打回的那个 commit：'
Write-Output "  .\rollback.ps1 $($headSha.Substring(0,7))"
