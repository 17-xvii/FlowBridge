import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
export const APP_ROOT = resolve(__dirname, "..");
export const DATA_DIR = join(APP_ROOT, "data");
export const CONFIG_PATH = join(DATA_DIR, "config.json");
export const LOG_PATH = join(DATA_DIR, "bridge.log");
export const FLOW_KERNEL_TOKEN_FILE = join(DATA_DIR, "flow-kernel.token");
export const FLOW_MCP_DIR = join(APP_ROOT, "runtime", "flow-mcp");
export const FLOW_HOME = process.env.FLOW_MCP_HOME || join(homedir(), ".flow-mcp");
export const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT || join(homedir(), "flow-mcp-out");

mkdirSync(DATA_DIR, { recursive: true });

export const DEFAULT_CONFIG = {
  port: 8788,
  host: "127.0.0.1",
  flowMcpPort: 18787, // 专属隔离端口，彻底避开外部原版 flow-mcp 占用的 8787
  flowMcpPortMigrated: true,
  cdpPort: 9333,
  apiKeyHint: "sk-flow-local", // 供面板显示和一键复制的本地密钥（本地网关对任意 Key 放行）
  flowProjectName: "FlowBridgeNB3",
  engineMode: "flow_only", // "flow_only" (默认 Google Flow) | "gemini_web_only" (手动切换 Gemini 网页版)
  defaultModel: "Nano Banana 3", // Flow 默认图像模型：Nano Banana 3 / Nano Banana 2.1 / Nano Banana 2 Lite
  thinkingLevel: "High", // Flow 思考深度（Thinking level）：Low / Medium / High（NB3 与 NB2.1 支持）
  defaultDownloadQuality: "upscaled", // "upscaled" = 2K 原生/放大, "original" = 1K 原生, "upscaled_4k" = 4K 放大, "upscaled_8k" = 8K 放大
  customDailyLimit: 0, // 0 = 按自动识别的账号会员档位套用官方参考日限额
  lowQuotaAlertPercent: 10, // Flow 剩余额度低于此百分比时显示醒目警告（0 = 关闭警告，默认 10%）
  outputDir: "", // 空字符串 = 默认 ~/flow-mcp-out；支持用户自定义任意目录
  maxOutputStorageGb: 10, // 出图目录最大保留空间（GB），默认 10 GB，最小不低于 1 GB
  customBrowserPath: "",
  pauseMinSeconds: 5,
  pauseMaxSeconds: 15,
  uploadTimeoutSeconds: 150, // 参考图上传与处理截断时间（秒），默认 150s，可自定义
  waitTimeoutSeconds: 360, // 单批出图最大等待截断时间（秒），默认 360s，可自定义
  coalesceWindowMs: 1400, // 同图同提示词并发自动合并窗口（毫秒）
  optimizeLargeRefImages: true, // 超大无透明 PNG 参考图自动转原分辨率 94% 高清 JPG，大幅加速首次上传
  enforceMaxConcurrency: true, // 全局通用：检测到 >=5 并发自动压成最多 4 张
  closeBrowserOnExit: false,
  closeAction: "hide", // "hide" = 默认隐藏到系统托盘, "exit" = 直接彻底退出
  autoOpenPanelOnStart: true,
  theme: "dark", // "dark" | "light" | "system"
};

export function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      const merged = { ...DEFAULT_CONFIG, ...parsed };
      let needPersist = false;
      // 兼容旧版配置中的 flow_prefer，统一平滑迁移为手动默认 Google Flow
      if (merged.engineMode !== "gemini_web_only") {
        merged.engineMode = "flow_only";
      }
      // 一次性平滑迁移旧默认端口 8787 -> 18787，彻底避免与 Antigravity/Claude 原版 flow-mcp 冲突
      if (!parsed.flowMcpPortMigrated && Number(merged.flowMcpPort) === 8787) {
        merged.flowMcpPort = 18787;
        merged.flowMcpPortMigrated = true;
        needPersist = true;
      }
      if (needPersist) {
        try {
          writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), "utf8");
        } catch {
          // ignore
        }
      }
      return merged;
    }
  } catch {
    // 配置损坏时回退默认配置
  }
  return { ...DEFAULT_CONFIG };
}

export function saveConfig(patch) {
  const merged = { ...loadConfig(), ...patch };
  merged.port = Math.max(1024, Math.min(65535, Number(merged.port) || 8788));
  merged.flowMcpPort = Math.max(1024, Math.min(65535, Number(merged.flowMcpPort) || 18787));
  merged.flowMcpPortMigrated = true;
  merged.cdpPort = Math.max(1024, Math.min(65535, Number(merged.cdpPort) || 9333));
  merged.pauseMinSeconds = Math.max(1, Math.min(120, Number(merged.pauseMinSeconds) || 5));
  merged.pauseMaxSeconds = Math.max(merged.pauseMinSeconds, Math.min(180, Number(merged.pauseMaxSeconds) || 15));
  merged.uploadTimeoutSeconds = Math.max(30, Math.min(900, Number(merged.uploadTimeoutSeconds) || 150));
  merged.waitTimeoutSeconds = Math.max(60, Math.min(1200, Number(merged.waitTimeoutSeconds) || 360));
  merged.coalesceWindowMs = Math.max(200, Math.min(5000, Number(merged.coalesceWindowMs) || 1400));
  const validModels = new Set(["Nano Banana 3", "Nano Banana 2.1", "Nano Banana 2 Lite"]);
  merged.defaultModel = validModels.has(merged.defaultModel) ? merged.defaultModel : "Nano Banana 3";
  const validThink = new Set(["Low", "Medium", "High"]);
  merged.thinkingLevel = validThink.has(merged.thinkingLevel) ? merged.thinkingLevel : "High";
  const validEngines = new Set(["flow_only", "gemini_web_only"]);
  merged.engineMode = validEngines.has(merged.engineMode) ? merged.engineMode : "flow_only";
  merged.customDailyLimit = Math.max(0, Math.min(5000, Number(merged.customDailyLimit) || 0));
  const rawLowPct = Number(merged.lowQuotaAlertPercent);
  merged.lowQuotaAlertPercent = Number.isFinite(rawLowPct) ? Math.max(0, Math.min(50, Math.round(rawLowPct))) : 10;
  merged.outputDir = String(merged.outputDir || "").trim();
  const rawGb = Number(merged.maxOutputStorageGb);
  merged.maxOutputStorageGb = Number.isFinite(rawGb) ? Math.max(1, Math.min(500, Math.round(rawGb * 10) / 10)) : 10;
  const validQ = new Set(["original", "upscaled", "upscaled_4k", "upscaled_8k"]);
  merged.defaultDownloadQuality = validQ.has(merged.defaultDownloadQuality) ? merged.defaultDownloadQuality : "upscaled";
  merged.optimizeLargeRefImages = merged.optimizeLargeRefImages !== false;
  merged.enforceMaxConcurrency = merged.enforceMaxConcurrency !== false;
  merged.closeBrowserOnExit = Boolean(merged.closeBrowserOnExit);
  const validClose = new Set(["hide", "exit"]);
  merged.closeAction = validClose.has(merged.closeAction) ? merged.closeAction : "hide";
  merged.autoOpenPanelOnStart = Boolean(merged.autoOpenPanelOnStart);
  merged.customBrowserPath = String(merged.customBrowserPath || "").trim();
  merged.flowProjectName = String(merged.flowProjectName || "FlowBridgeNB3").trim() || "FlowBridgeNB3";
  merged.apiKeyHint = String(merged.apiKeyHint || "sk-flow-local").trim() || "sk-flow-local";
  const validThemes = new Set(["dark", "light", "system"]);
  merged.theme = validThemes.has(merged.theme) ? merged.theme : "dark";

  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

export function resetConfigToDefaults() {
  const fresh = { ...DEFAULT_CONFIG };
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(fresh, null, 2), "utf8");
  return fresh;
}
