#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { FLOW_KERNEL_TOKEN_FILE, FLOW_MCP_DIR, loadConfig } from "./config-store.mjs";
import { resolveBestBrowser } from "./browser-detect.mjs";
import { getEffectiveOutputDir } from "./storage-manager.mjs";

const cfg = loadConfig();
const browser = resolveBestBrowser(cfg.customBrowserPath);

if (browser && !process.env.FLOW_MCP_CHROME) {
  process.env.FLOW_MCP_CHROME = browser.path;
}
if (!process.env.FLOW_MCP_OUTPUT) process.env.FLOW_MCP_OUTPUT = getEffectiveOutputDir(cfg);
if (!process.env.FLOW_MCP_PORT) process.env.FLOW_MCP_PORT = String(cfg.flowMcpPort || 18787);
if (!process.env.FLOW_MCP_TOKEN_FILE) process.env.FLOW_MCP_TOKEN_FILE = FLOW_KERNEL_TOKEN_FILE;
if (!process.env.FLOW_MCP_CDP_PORT) process.env.FLOW_MCP_CDP_PORT = String(cfg.cdpPort);
if (!process.env.FLOW_MCP_PAUSE_MIN_S) process.env.FLOW_MCP_PAUSE_MIN_S = String(cfg.pauseMinSeconds);
if (!process.env.FLOW_MCP_PAUSE_MAX_S) process.env.FLOW_MCP_PAUSE_MAX_S = String(cfg.pauseMaxSeconds);
if (!process.env.FLOW_MCP_UPLOAD_TIMEOUT_S) process.env.FLOW_MCP_UPLOAD_TIMEOUT_S = String(cfg.uploadTimeoutSeconds ?? 150);
if (!process.env.FLOW_MCP_IMAGE_TIMEOUT_S) process.env.FLOW_MCP_IMAGE_TIMEOUT_S = String(cfg.waitTimeoutSeconds ?? 360);

const { LocalCore } = await import(pathToFileURL(join(FLOW_MCP_DIR, "dist", "core.js")).href);
const { PORT, startServer } = await import(pathToFileURL(join(FLOW_MCP_DIR, "dist", "server.js")).href);

const role = await startServer(new LocalCore());
console.log(`[flow-daemon] role=${role} url=http://127.0.0.1:${PORT} browser=${process.env.FLOW_MCP_CHROME || "auto"}`);

if (role === "client") {
  console.log("[flow-daemon] Existing flow-mcp owner detected.");
  process.exit(0);
}
if (role === "none") {
  console.error(`[flow-daemon] Port ${PORT} is occupied by another program.`);
  process.exit(1);
}

// 优雅退出信号监听
const shutdown = () => {
  console.log("[flow-daemon] Exiting cleanly...");
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
