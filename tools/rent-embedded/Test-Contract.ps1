param([Parameter(Mandatory=$true)][string]$Engine)
$ErrorActionPreference = "Stop"
$enginePath = (Resolve-Path $Engine).Path
$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$fixture = Join-Path $root "worker/rent/client-contract-fixture.mjs"
$scratch = Join-Path ([IO.Path]::GetTempPath()) ("cathe-contract-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $scratch | Out-Null
$output = Join-Path $scratch "fixture.json"
$oldOutput = $env:CATHE_FIXTURE_OUTPUT
$oldPort = $env:CATHE_TEST_PORT
$oldOrder = $env:CATHE_TEST_ORDER
$env:CATHE_FIXTURE_OUTPUT = $output
$server = $null
try {
  $node = (Get-Command node -ErrorAction Stop).Source
  $server = Start-Process -FilePath $node -ArgumentList @("`"$fixture`"") -WorkingDirectory $root -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $scratch "stdout.log") -RedirectStandardError (Join-Path $scratch "stderr.log")
  for ($i = 0; $i -lt 30 -and !(Test-Path $output); $i++) {
    $server.Refresh(); if ($server.HasExited) { throw "Fixture server exited: $(Get-Content (Join-Path $scratch 'stderr.log') -Raw)" }
    Start-Sleep -Seconds 1
  }
  if (!(Test-Path $output)) { throw "Fixture server timed out" }
  $config = Get-Content $output -Raw | ConvertFrom-Json
  $env:CATHE_TEST_PORT = [string]$config.port
  $env:CATHE_TEST_ORDER = $config.orderNo
  $flutter = Join-Path $enginePath "flutter"
  New-Item -ItemType Directory -Force -Path (Join-Path $flutter "test") | Out-Null
  $testName = "cathe_contract_" + [guid]::NewGuid().ToString("N") + "_test.dart"
  $testFile = Join-Path $flutter "test/$testName"
  Copy-Item (Join-Path $PSScriptRoot "cathe_contract_local_test.dart") $testFile
  try {
    Push-Location $flutter
    try { & flutter test "test/$testName" --no-pub; if ($LASTEXITCODE -ne 0) { throw "Contract test failed" } } finally { Pop-Location }
  } finally { Remove-Item -LiteralPath $testFile -Force -ErrorAction SilentlyContinue }
} finally {
  if ($server) { $server.Refresh(); if (!$server.HasExited) { Stop-Process -Id $server.Id -Force } }
  $env:CATHE_FIXTURE_OUTPUT = $oldOutput; $env:CATHE_TEST_PORT = $oldPort; $env:CATHE_TEST_ORDER = $oldOrder
  if (Test-Path $scratch) { Remove-Item $scratch -Recurse -Force }
}
