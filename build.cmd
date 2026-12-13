@echo off
chcp 65001 >nul
title FlowBridge 源码一键构建
cd /d "%~dp0"

echo ========================================================
echo   FlowBridge 源码一键构建脚本
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERR] 未检测到 Node.js，请先安装 Node.js 22+ ^(https://nodejs.org/^)
  pause
  exit /b 1
)

if not exist "runtime\flow-mcp\dist\core.js" (
  echo [1/3] 正在拉取并编译上游内核 GTAI-1/flow-mcp ...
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
  echo [1/3] 已检测到 runtime\flow-mcp 编译产物，跳过拉取。
)

echo [2/3] 正在编译 Windows 系统托盘宿主 FlowBridge.exe ...
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [ERR] 未找到 .NET Framework 4.x 编译器: %CSC%
  pause
  exit /b 1
)
"%CSC%" /nologo /optimize+ /target:winexe /platform:anycpu /win32icon:tray\app.ico /out:FlowBridge.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll tray\FlowBridgeTray.cs
if errorlevel 1 (
  echo [ERR] FlowBridge.exe 编译失败
  pause
  exit /b 1
)

echo [3/3] 构建完成！双击 FlowBridge.exe 即可启动。
echo.
pause
