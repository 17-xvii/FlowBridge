@echo off
chcp 65001 >nul
title FlowBridge 源码一键构建
cd /d "%~dp0"

echo ========================================================
echo   FlowBridge v1.2.0 源码一键构建脚本
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERR] 未检测到 Node.js，请先安装 Node.js 22+ ^(https://nodejs.org/^)
  pause
  exit /b 1
)

if not exist "runtime\flow-mcp\dist\core.js" (
  echo [1/4] 正在拉取并编译上游内核 GTAI-1/flow-mcp ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$rt = Join-Path (Get-Location).Path 'runtime'; " ^
    "New-Item -ItemType Directory -Force -Path $rt | Out-Null; " ^
    "$zip = Join-Path $rt 'flow-mcp.zip'; " ^
    "$tmp = Join-Path $rt 'flow-mcp-tmp'; " ^
    "$dst = Join-Path $rt 'flow-mcp'; " ^
    "if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }; " ^
    "if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }; " ^
    "Invoke-WebRequest -Uri 'https://github.com/GTAI-1/flow-mcp/archive/refs/heads/main.zip' -OutFile $zip -UseBasicParsing; " ^
    "Expand-Archive -Path $zip -DestinationPath $tmp -Force; " ^
    "Move-Item (Join-Path $tmp 'flow-mcp-main') $dst; " ^
    "Remove-Item -Force $zip; Remove-Item -Recurse -Force $tmp; " ^
    "$flowTs = Join-Path $dst 'src\flow.ts'; " ^
    "$content = Get-Content $flowTs -Raw -Encoding UTF8; " ^
    "$content = $content -replace 'await page\.keyboard\.type\(prompt\.replace\(/\\s\*\\n\+\\s\*/g, \" \"\)\.trim\(\), \{ delay: 8 \}\);', 'await page.keyboard.insertText(prompt.replace(/\s*\n+\s*/g, \" \").trim());'; " ^
    "[System.IO.File]::WriteAllText($flowTs, $content, [System.Text.UTF8Encoding]::new($false));"
  pushd runtime\flow-mcp
  call npm install
  call npm run build
  popd
) else (
  echo [1/4] 已检测到 runtime\flow-mcp 编译产物，跳过拉取。
)

if not exist "tray\webview2\Microsoft.Web.WebView2.WinForms.dll" (
  echo [2/4] 正在拉取微软官方 WebView2 轻量 DLL ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$wv = Join-Path (Get-Location).Path 'tray\webview2'; " ^
    "$tmp = Join-Path $env:TEMP 'fb-wv2-nuget'; " ^
    "if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }; " ^
    "New-Item -ItemType Directory -Force -Path $tmp, $wv | Out-Null; " ^
    "Invoke-WebRequest -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.2903.40' -OutFile (Join-Path $tmp 'wv2.zip') -UseBasicParsing; " ^
    "Expand-Archive -Path (Join-Path $tmp 'wv2.zip') -DestinationPath $tmp -Force; " ^
    "$net = Get-ChildItem (Join-Path $tmp 'lib') -Directory | Where-Object { $_.Name -match '^net4' } | Select-Object -First 1; " ^
    "Copy-Item (Join-Path $net.FullName 'Microsoft.Web.WebView2.Core.dll') $wv -Force; " ^
    "Copy-Item (Join-Path $net.FullName 'Microsoft.Web.WebView2.WinForms.dll') $wv -Force; " ^
    "Copy-Item (Join-Path $tmp 'runtimes\win-x64\native\WebView2Loader.dll') $wv -Force; " ^
    "Remove-Item -Recurse -Force $tmp"
) else (
  echo [2/4] 已检测到 tray\webview2 组件，跳过拉取。
)

echo [3/4] 正在编译原生深色 WebView2 托盘宿主 FlowBridge.exe ...
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [ERR] 未找到 .NET Framework 4.x 编译器: %CSC%
  pause
  exit /b 1
)
"%CSC%" /nologo /optimize+ /target:winexe /platform:x64 /win32icon:tray\app.ico /out:FlowBridge.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:tray\webview2\Microsoft.Web.WebView2.Core.dll /r:tray\webview2\Microsoft.Web.WebView2.WinForms.dll tray\FlowBridgeTray.cs
if errorlevel 1 (
  echo [ERR] FlowBridge.exe 编译失败
  pause
  exit /b 1
)

echo [4/4] 构建完成！双击 FlowBridge.exe 即可启动。
echo.
pause
