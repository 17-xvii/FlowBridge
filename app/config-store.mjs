import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
export const APP_ROOT = resolve(__dirname, "..");
export const DATA_DIR = join(APP_ROOT, "data");
export const CONFIG_PATH = join(DATA_DIR, "config.json");
export const LOG_PATH = join(DATA_DIR, "bridge.log");
export const FLOW_MCP_DIR = join(APP_ROOT, "runtime", "flow-mcp");
export const FLOW_HOME = process.env.FLOW_MCP_HOME || join(homedir(), ".flow-mcp");
export const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT || join(homedir(), "flow-mcp-out");

mkdirSync(DATA_DIR, { recursive: true });

export const DEFAULT_CONFIG = {
  port: 8788,
  host: "127.0.0.1",
  flowMcpPort: 8787,
  cdpPort: 9333,
  flowProjectName: "FlowBridgeNB3",
  defaultDownloadQuality: "upscaled", // "upscaled" = 2K, "original" = 1K
  customBrowserPath: "",
  pauseMinSeconds: 5,
  pauseMaxSeconds: 15,
  waitTimeoutSeconds: 300,
  closeBrowserOnExit: false,
  autoOpenPanelOnStart: true,
};

export function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      return { ...DEFAULT_CONFIG, ...parsed };
    }
  } catch {
    // 配置损坏时回退默认配置
  }
  return { ...DEFAULT_CONFIG };
}

export function saveConfig(patch) {
  const merged = { ...loadConfig(), ...patch };
  // 参数范围防护
  merged.port = Math.max(1024, Math.min(65535, Number(merged.port) || 8788));
  merged.flowMcpPort = Math.max(1024, Math.min(65535, Number(merged.flowMcpPort) || 8787));
  merged.cdpPort = Math.max(1024, Math.min(65535, Number(merged.cdpPort) || 9333));
  merged.pauseMinSeconds = Math.max(1, Math.min(120, Number(merged.pauseMinSeconds) || 5));
  merged.pauseMaxSeconds = Math.max(merged.pauseMinSeconds, Math.min(180, Number(merged.pauseMaxSeconds) || 15));
  merged.waitTimeoutSeconds = Math.max(60, Math.min(600, Number(merged.waitTimeoutSeconds) || 300));
  merged.defaultDownloadQuality = merged.defaultDownloadQuality === "original" ? "original" : "upscaled";
  merged.closeBrowserOnExit = Boolean(merged.closeBrowserOnExit);
  merged.autoOpenPanelOnStart = Boolean(merged.autoOpenPanelOnStart);
  merged.customBrowserPath = String(merged.customBrowserPath || "").trim();
  merged.flowProjectName = String(merged.flowProjectName || "FlowBridgeNB3").trim() || "FlowBridgeNB3";

  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}
