[CmdletBinding()]
param([string]$Destination = 'E:\project\tools\mdmeow-test')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$exe = Join-Path $Destination 'MDmeow-Test.exe'
$running = Get-Process -Name 'MDmeow-Test' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
if ($running) { throw 'Close MDmeow-Test before rebuilding. The installed version can remain open.' }
New-Item -ItemType Directory -Force $Destination | Out-Null
Push-Location $root
try {
    pnpm tauri build --no-bundle --features local-test --config src-tauri/tauri.test.conf.json
    if ($LASTEXITCODE -ne 0) { throw "Test build failed: $LASTEXITCODE" }
    Copy-Item (Join-Path $root 'src-tauri\target\release\MDmeow.exe') "$exe.new" -Force
    Move-Item "$exe.new" $exe -Force
    $settings = Join-Path $Destination 'settings.toml'
    if (!(Test-Path $settings)) {
        @('language = "zh-CN"','auto_check_updates = false','open_last_session = false','open_with_prompt_dismissed = true') | Set-Content $settings -Encoding ASCII
    }
    Get-Item $exe | Select-Object FullName,Length,LastWriteTime
    (Get-Item $exe).VersionInfo | Select-Object FileVersion,ProductVersion
} finally { Pop-Location }
