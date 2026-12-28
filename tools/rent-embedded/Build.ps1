param(
  [Parameter(Mandatory=$true)][string]$Engine,
  [Parameter(Mandatory=$true)][string]$OutDir
)
$ErrorActionPreference = "Stop"
$enginePath = (Resolve-Path $Engine).Path
$destination = [System.IO.Path]::GetFullPath($OutDir)
$stage = Join-Path $destination "CATHE-Rental-Windows-x64"
$bundle = Join-Path $destination "CATHE-Rental-Windows-x64.zip"
if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath $bundle)) {
  throw "Output already exists. Choose a fresh output directory to avoid stale files or overwriting existing data."
}
$overlay = Join-Path $PSScriptRoot "apply_overlay.py"
& python $overlay $enginePath
if ($LASTEXITCODE -ne 0) { throw "Cannot apply engine overlay." }
Push-Location $enginePath
try {
  Push-Location flutter
  try {
    & flutter pub get --enforce-lockfile
    if ($LASTEXITCODE -ne 0) { throw "Flutter dependencies failed." }
    New-Item -ItemType Directory -Force -Path test | Out-Null
    $testId = [guid]::NewGuid().ToString("N")
    $apiTest = "test/cathe_rental_api_${testId}_test.dart"
    $widgetTest = "test/cathe_rental_widget_${testId}_test.dart"
    try {
      Copy-Item (Join-Path $PSScriptRoot "cathe_rental_api_test.dart") $apiTest
      Copy-Item (Join-Path $PSScriptRoot "cathe_rental_widget_test.dart") $widgetTest
      & flutter test $apiTest $widgetTest --no-pub
      if ($LASTEXITCODE -ne 0) { throw "Rental client tests failed." }
    } finally {
      Remove-Item -LiteralPath $apiTest, $widgetTest -Force -ErrorAction SilentlyContinue
    }
    & dart analyze lib/cathe_rental.dart
    if ($LASTEXITCODE -ne 0) { throw "CATHE Dart analysis failed." }
  } finally { Pop-Location }
  & python ./build.py --portable --flutter --skip-portable-pack --hwcodec
  if ($LASTEXITCODE -ne 0) { throw "Native engine build failed." }
  $built = Join-Path $enginePath "flutter/build/windows/x64/runner/Release"
  $exe = Join-Path $built "CatheRental.exe"
  $native = Join-Path $built "librustdesk.dll"
  if (!(Test-Path $exe) -or !(Test-Path $native)) { throw "Native output missing." }
  New-Item -ItemType Directory -Force -Path $destination | Out-Null
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  Copy-Item "$built/*" $stage -Recurse -Force
  Copy-Item LICENCE (Join-Path $stage "LICENSE-RustDesk-AGPL-3.0.txt")
  Copy-Item (Join-Path $PSScriptRoot "README-client.txt") $stage
  Compress-Archive -Path "$stage/*" -DestinationPath $bundle -Force
  Get-FileHash -Algorithm SHA256 $bundle
} finally { Pop-Location }
