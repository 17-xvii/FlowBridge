@echo off
chcp 65001 >nul
title FlowBridge 一键导出绿色分享包
cd /d "%~dp0"

echo ========================================================
echo   FlowBridge 绿色分享包导出工具（免装 Node.js / Git）
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = (Get-Location).Path; " ^
  "$dist = Join-Path (Split-Path $root -Parent) 'FlowBridge-绿色分享版'; " ^
  "$zip  = Join-Path (Split-Path $root -Parent) 'FlowBridge-绿色分享版.zip'; " ^
  "if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }; " ^
  "if (Test-Path $zip)  { Remove-Item -Force $zip }; " ^
  "New-Item -ItemType Directory -Force -Path $dist | Out-Null; " ^
  "Copy-Item (Join-Path $root 'FlowBridge.exe') $dist -Force; " ^
  "Copy-Item (Join-Path $root '使用说明.txt') $dist -Force; " ^
  "Copy-Item (Join-Path $root 'app') (Join-Path $dist 'app') -Recurse -Force; " ^
  "Copy-Item (Join-Path $root 'tray') (Join-Path $dist 'tray') -Recurse -Force; " ^
  "Copy-Item (Join-Path $root 'runtime') (Join-Path $dist 'runtime') -Recurse -Force; " ^
  "New-Item -ItemType Directory -Force -Path (Join-Path $dist 'data') | Out-Null; " ^
  "$nodeSrc = (Get-Command node -ErrorAction SilentlyContinue).Source; " ^
  "if ($nodeSrc -and (Test-Path $nodeSrc)) { " ^
  "  $nodeDir = Join-Path $dist 'runtime\node'; " ^
  "  New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null; " ^
  "  Copy-Item $nodeSrc (Join-Path $nodeDir 'node.exe') -Force; " ^
  "  Write-Host '[OK] 已内置便携版 node.exe（对方电脑无需安装 Node.js）'; " ^
  "} else { Write-Host '[WARN] 未找到本地 node.exe，分享包将依赖对方电脑的 Node.js'; }; " ^
  "Write-Host '正在压缩打包，请稍候...'; " ^
  "Compress-Archive -Path $dist -DestinationPath $zip -Force; " ^
  "Remove-Item -Recurse -Force $dist; " ^
  "$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1); " ^
  "Write-Host ('[DONE] 导出完成: ' + $zip + ' (' + $mb + ' MB)'); " ^
  "Write-Host '注意：分享包完全不包含你的 Google 登录态、日志和个人配置，可放心发给朋友。'"

echo.
pause
