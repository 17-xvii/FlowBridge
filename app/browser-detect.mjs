import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * 自动探测 Windows 上可用的 Chromium 系浏览器（零硬编码用户名，适配分享给任意他人电脑）
 * 探测顺序：用户手动指定 -> Google Chrome -> Microsoft Edge -> Brave -> Chromium
 */
export function detectBrowsers(customPath = "") {
  const localApp = process.env.LOCALAPPDATA || "";
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";
  const progFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

  const candidates = [
    customPath ? { name: "自定义浏览器", path: customPath, kind: "custom" } : null,
    { name: "Google Chrome (64位)", path: join(progFiles, "Google", "Chrome", "Application", "chrome.exe"), kind: "chrome" },
    { name: "Google Chrome (32位)", path: join(progFilesX86, "Google", "Chrome", "Application", "chrome.exe"), kind: "chrome" },
    localApp
      ? { name: "Google Chrome (用户目录)", path: join(localApp, "Google", "Chrome", "Application", "chrome.exe"), kind: "chrome" }
      : null,
    { name: "Microsoft Edge", path: join(progFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"), kind: "edge" },
    { name: "Microsoft Edge (64位)", path: join(progFiles, "Microsoft", "Edge", "Application", "msedge.exe"), kind: "edge" },
    { name: "Brave Browser", path: join(progFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), kind: "brave" },
    localApp
      ? { name: "Brave Browser (用户目录)", path: join(localApp, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), kind: "brave" }
      : null,
    { name: "Ego Lite (Chromium)", path: join(progFiles, "Citro Labs", "ego lite", "Application", "ego.exe"), kind: "chromium" },
  ].filter(Boolean);

  const seen = new Set();
  const found = [];
  for (const item of candidates) {
    const key = item.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsSync(item.path)) {
      found.push(item);
    }
  }
  return found;
}

export function resolveBestBrowser(customPath = "") {
  if (customPath && existsSync(customPath)) {
    return { name: "自定义浏览器", path: customPath, kind: "custom" };
  }
  const found = detectBrowsers("");
  return found[0] || null;
}
