param([string]$OutDir = (Join-Path $PSScriptRoot "out"))
$ErrorActionPreference = "Stop"
$framework = Join-Path $env:WINDIR "Microsoft.NET/Framework64/v4.0.30319"
$csc = Join-Path $framework "csc.exe"
if (!(Test-Path $csc)) { throw "Windows x64 .NET Framework compiler not found." }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$exe = Join-Path $OutDir "CatHe-Rental-Remote-x64.exe"
& $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$exe" "/reference:$framework/System.Net.Http.dll" "/reference:$framework/System.Web.Extensions.dll" (Join-Path $PSScriptRoot "CatHeRentalRemote.cs")
if ($LASTEXITCODE -ne 0) { throw "Compile failed." }
$test = Start-Process -FilePath $exe -ArgumentList "--self-test" -Wait -PassThru
if ($test.ExitCode -ne 0) { throw "x64 self-test failed: $($test.ExitCode)" }
Get-FileHash -Algorithm SHA256 $exe
