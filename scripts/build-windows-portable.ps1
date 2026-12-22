param(
  [string]$Target = "x86_64-pc-windows-msvc",
  [switch]$SkipIcon
)

$ErrorActionPreference = "Stop"

$rootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$packageJsonPath = Join-Path $rootDir "package.json"
$packageJson = Get-Content $packageJsonPath -Raw | ConvertFrom-Json

$appName = "MAIN"
$version = $packageJson.version
$targetReleaseDir = Join-Path $rootDir "src-tauri\target\$Target\release"
$portableOutputRoot = Join-Path $rootDir "src-tauri\target\release"
$portableDir = Join-Path $portableOutputRoot "portable"
$sourceExe = Join-Path $targetReleaseDir "$appName.exe"
$portableExe = Join-Path $portableDir "$appName-$version-windows-portable.exe"
$portableZip = Join-Path $portableDir "${appName}_${version}_windows_x64.zip"
$runtimeSource = Join-Path $rootDir "src-tauri\browser-runtime\runtime"
$portableRuntime = Join-Path $portableDir "browser-runtime"
$portableScripts = Join-Path $portableDir "scripts"

if ([string]::IsNullOrWhiteSpace($Target)) {
  throw "Windows target cannot be empty. Use x86_64-pc-windows-msvc for Windows 11 x64 builds."
}

Write-Host "Building Windows portable package for target: $Target"
rustup target add $Target

if (!$SkipIcon) {
  npm run icon:app
}

cargo clean -p tauri-app --manifest-path "$rootDir\src-tauri\Cargo.toml"
npm run tauri build -- --target $Target --no-bundle
if ($LASTEXITCODE -ne 0) {
  throw "Windows portable build failed with exit code $LASTEXITCODE"
}

if (!(Test-Path $sourceExe)) {
  throw "Missing built Windows executable: $sourceExe"
}
if (!(Test-Path (Join-Path $runtimeSource "manifest.json"))) {
  throw "Missing staged headless browser resources: $runtimeSource"
}

New-Item -ItemType Directory -Force -Path $portableDir | Out-Null
Copy-Item $sourceExe $portableExe -Force
Remove-Item -LiteralPath $portableRuntime -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $portableRuntime, $portableScripts | Out-Null
Copy-Item -LiteralPath $runtimeSource -Destination $portableRuntime -Recurse -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "browser_evaluate.mjs") -Destination $portableScripts -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "computer_use.mjs") -Destination $portableScripts -Force
Copy-Item -LiteralPath (Join-Path $rootDir "src-tauri\sidecars\feishu_adapter_sidecar.mjs") -Destination $portableScripts -Force
Compress-Archive -LiteralPath @($portableExe, $portableScripts, $portableRuntime) -DestinationPath $portableZip -Force

Write-Host ""
Write-Host "Created Windows portable build:"
Write-Host "  $portableZip"
Write-Host ""
Write-Host "Target:"
Write-Host "  $Target"
Write-Host ""
Write-Host "Notes:"
Write-Host "- This is a Windows 11 x64-compatible portable build when Target is x86_64-pc-windows-msvc."
Write-Host "- Keep scripts and browser-runtime beside the executable. No installer is required."
Write-Host "- Target PCs still need Microsoft Edge WebView2 Runtime."
