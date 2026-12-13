import { execFileSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { APP_ROOT } from "./config-store.mjs";

const STARTUP_DIR = join(
  process.env.APPDATA || "",
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Startup",
);
export const STARTUP_LNK = join(STARTUP_DIR, "FlowBridge.lnk");
export const TRAY_EXE = join(APP_ROOT, "FlowBridge.exe");

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export function getAutostartStatus() {
  return {
    enabled: Boolean(process.env.APPDATA && existsSync(STARTUP_LNK)),
    shortcutPath: STARTUP_LNK,
    targetExe: TRAY_EXE,
    targetExists: existsSync(TRAY_EXE),
  };
}

export function setAutostart(enabled) {
  if (!process.env.APPDATA) {
    throw new Error("未找到当前用户的 APPDATA 环境变量，无法设置开机自启。");
  }
  if (!enabled) {
    if (existsSync(STARTUP_LNK)) unlinkSync(STARTUP_LNK);
    return getAutostartStatus();
  }
  if (!existsSync(TRAY_EXE)) {
    throw new Error(`未找到托盘程序 ${TRAY_EXE}，请先完成编译构建。`);
  }
  const script = `
    $ws = New-Object -ComObject WScript.Shell;
    $sc = $ws.CreateShortcut(${psQuote(STARTUP_LNK)});
    $sc.TargetPath = ${psQuote(TRAY_EXE)};
    $sc.Arguments = '--silent';
    $sc.WorkingDirectory = ${psQuote(APP_ROOT)};
    $sc.Description = 'FlowBridge - Google Flow Nano Banana 3 本地生图网关';
    $sc.Save();
  `;
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, timeout: 15_000 },
  );
  return getAutostartStatus();
}
