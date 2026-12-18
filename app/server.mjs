#!/usr/bin/env node
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_ROOT,
  DATA_DIR,
  FLOW_HOME,
  FLOW_KERNEL_TOKEN_FILE,
  FLOW_MCP_DIR,
  LOG_PATH,
  OUTPUT_ROOT,
  loadConfig,
  resetConfigToDefaults,
  saveConfig,
} from "./config-store.mjs";
import { detectBrowsers, resolveBestBrowser } from "./browser-detect.mjs";
import { getAutostartStatus, setAutostart } from "./autostart.mjs";
import {
  TIER_SPECS,
  detectFlowAccountTierViaCdp,
  enforceTierQuality,
  getTodayUsageSummary,
  loadAccountState,
  recordGeminiGeneratedImages,
  recordGeneratedImages,
  resetGeminiTodayUsage,
  resetTodayUsage,
} from "./account-quota.mjs";
import { inspectFlowDialogsViaCdp, resolveFlowDialogsViaCdp } from "./flow-onboarding.mjs";
import {
  archiveImageToOutputDir,
  enforceOutputStorageLimit,
  getEffectiveOutputDir,
  getOutputStorageStats,
} from "./storage-manager.mjs";
import {
  closeGeminiTabsViaCdp,
  fetchGeminiWebUsageViaCdp,
  generateViaGeminiWeb,
  getGeminiWebInFlightCount,
  loadGeminiUsageState,
  mapAspectToGeminiWeb,
} from "./gemini-web.mjs";
import { optimizeLargeRefImage } from "./ref-optimizer.mjs";

const APP_VERSION = "1.3.10";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PANEL_HTML_PATH = join(__dirname, "panel.html");
const FAVICON_ICO_PATH = join(APP_ROOT, "tray", "app.ico");
// 使用 FlowBridge 专属内核凭证文件，彻底杜绝外部原版 flow-mcp 覆盖 ~/.flow-mcp/token 引发 401
const TOKEN_FILE = process.env.FLOW_MCP_TOKEN_FILE || (process.env.FLOW_MCP_HOME ? join(FLOW_HOME, "token") : FLOW_KERNEL_TOKEN_FILE);
const REF_DIR = join(FLOW_HOME, "bridge-refs");
const SERVED_FILES = new Map();
const MAX_FLOW_CONCURRENCY = 4;

mkdirSync(REF_DIR, { recursive: true });
mkdirSync(OUTPUT_ROOT, { recursive: true });

let config = loadConfig();
const PORT = Number(process.env.FLOW_BRIDGE_PORT || config.port);
const HOST = process.env.FLOW_BRIDGE_HOST || config.host;
const FLOW_PORT = Number(process.env.FLOW_MCP_PORT || config.flowMcpPort);
const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT || config.cdpPort);
const FLOW_BASE = `http://127.0.0.1:${FLOW_PORT}`;
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;

const NB3_ASPECTS = [
  { label: "1:1", value: 1 / 1 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
  { label: "16:9", value: 16 / 9 },
  { label: "9:16", value: 9 / 16 },
  { label: "3:2", value: 3 / 2 },
  { label: "2:3", value: 2 / 3 },
  { label: "5:4", value: 5 / 4 },
  { label: "4:5", value: 4 / 5 },
  { label: "21:9", value: 21 / 9 },
  { label: "4:1", value: 4 / 1 },
  { label: "1:4", value: 1 / 4 },
  { label: "8:1", value: 8 / 1 },
  { label: "1:8", value: 1 / 8 },
];

const CLASSIC_ASPECTS = [
  { label: "1:1", value: 1 / 1 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
  { label: "16:9", value: 16 / 9 },
  { label: "9:16", value: 9 / 16 },
];

// 向所有客户端（/v1/models、/v1beta/models）暴露的精简模型列表：仅直出 Google Flow 原生 3 款有效 0 积分模型
// 其他第三方旧别名/兼容名仅在 resolveFlowModel() 中静默兼容，不再污染客户端下拉列表
const MODEL_CATALOG = [
  { id: "nano-banana-3", displayName: "Nano Banana 3", flowModel: "Nano Banana 3", primary: true },
  { id: "nano-banana-2.1", displayName: "Nano Banana 2.1", flowModel: "Nano Banana 2.1", primary: true },
  { id: "nano-banana-2-lite", displayName: "Nano Banana 2 Lite", flowModel: "Nano Banana 2 Lite", primary: true },
];

const FLOW_IMAGE_MODELS = [
  { id: "nano-banana-3", name: "Nano Banana 3", note: "推荐" },
  { id: "nano-banana-2.1", name: "Nano Banana 2.1", note: "轻量高额度" },
  { id: "nano-banana-2-lite", name: "Nano Banana 2 Lite", note: "极速高额度" },
];

function resolveThinkingLevel(raw, fallback = "High") {
  const fb = ["Low", "Medium", "High"].includes(fallback) ? fallback : "High";
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return fb;
  if (s === "low" || s === "minimal" || s === "低") return "Low";
  if (s === "medium" || s === "default" || s === "mid" || s === "中") return "Medium";
  if (s === "high" || s === "max" || s === "高") return "High";
  return fb;
}

function resolveFlowModel(requestedModel, fallbackModel) {
  const fallback = ["Nano Banana 3", "Nano Banana 2.1", "Nano Banana 2 Lite"].includes(fallbackModel)
    ? fallbackModel
    : "Nano Banana 3";
  const raw = String(requestedModel || "").trim();
  if (!raw) return fallback;
  const s = raw.toLowerCase();
  if (/lite|2[\s._-]*lite/.test(s)) return "Nano Banana 2 Lite";
  if (/2\.1|2[\s._-]*1/.test(s)) return "Nano Banana 2.1";
  if (/banana[\s._-]*3|\bnb[\s._-]*3\b|gemini-3(?:\.1)?-(?:pro|flash)-image/.test(s)) return "Nano Banana 3";
  if (/banana[\s._-]*2(?:\b|$)/.test(s)) return "Nano Banana 2.1";
  return fallback;
}

function clampAspectForModel(aspectRatio, flowModel) {
  if (!aspectRatio || flowModel !== "Nano Banana 2 Lite") {
    return { aspectRatio, downgradedNote: "" };
  }
  if (CLASSIC_ASPECTS.some((a) => a.label === aspectRatio)) {
    return { aspectRatio, downgradedNote: "" };
  }
  const src = NB3_ASPECTS.find((a) => a.label === aspectRatio);
  const ratio = src ? src.value : 1;
  let best = CLASSIC_ASPECTS[0];
  let minDiff = Infinity;
  for (const item of CLASSIC_ASPECTS) {
    const diff = Math.abs(Math.log(ratio / item.value));
    if (diff < minDiff) {
      minDiff = diff;
      best = item;
    }
  }
  return {
    aspectRatio: best.label,
    downgradedNote: `Nano Banana 2 Lite 已自动将规格 ${aspectRatio} 对齐为 ${best.label}`,
  };
}

let recentLogs = [];
let lastFlowProbe = { checkedAt: 0, flow: {} };
let lastDialogScan = { checkedAt: 0, dialogs: [] };
let accountState = loadAccountState();
let accountDetectInFlight = null;
let lastAccountDetectAttempt = 0;
let geminiUsageState = loadGeminiUsageState();
let geminiUsageInFlight = null;
let lastGeminiUsageAttempt = 0;
let lastSizeTrace = null;

// ---------- 全局通用并发监控与同单合并（x2/x3/x4）状态 ----------
// 适用于所有接入 http://127.0.0.1:8788 的生图软件、插件和脚本
const pendingBatches = new Map(); // batchKey -> { key, prompt, refFiles, aspectRatio, downloadQuality, slots: [], totalImages, timer }
const runningBatches = new Map(); // batchId -> { id, jobId, engine, startedAt, variants, model, uploadTimeoutSec, imageTimeoutSec, progress, promptPreview }
let lastCompletedProgress = null; // 完成后短暂保留 10s 供面板展示“已完成 100%”
let lastProgressPollAt = 0;
const concurrencyStats = {
  mergedBatches: 0,
  clampedCount: 0,
  lastClampNote: "",
};

function parsePacingProgress(pacingText, variants = 1, startedAt = Date.now(), imageTimeoutSec = 360) {
  const m = String(pacingText || "").match(/(\d+)\s*s/i);
  const remainSec = m ? Math.max(1, Number(m[1])) : 0;
  const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const totalCount = Math.max(1, Number(variants || 1));
  return {
    stage: "pacing",
    stageLabel: remainSec > 0 ? `防风控冷却中（还有 ${remainSec}s）` : "防风控冷却中",
    percent: 6,
    detail: remainSec > 0
      ? `为保护账号零风险，Flow 批次间隔自动冷却中，还有 ${remainSec} 秒自动开始生成`
      : "正在等待前一批次防风控冷却结束，马上自动开始",
    elapsedSec,
    timeoutSec: imageTimeoutSec,
    pacingSeconds: remainSec,
    items: Array.from({ length: totalCount }, (_, i) => ({ index: i + 1, percent: 0, status: "pending" })),
    raw: String(pacingText || ""),
  };
}

function parseFlowProgress(raw, variants = 1, startedAt = Date.now(), uploadTimeoutSec = 150, imageTimeoutSec = 360) {
  const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const text = String(raw || "").trim();
  const base = {
    stage: "queued",
    stageLabel: "准备提交任务",
    percent: 4,
    detail: `已耗时 ${elapsedSec}s`,
    elapsedSec,
    timeoutSec: imageTimeoutSec,
    items: [],
    raw: text,
  };
  if (!text) return base;

  if (text.startsWith("setup:")) {
    return { ...base, stage: "setup", stageLabel: "配置模型与并发", percent: 8, detail: text.slice(6) || `已耗时 ${elapsedSec}s` };
  }
  if (text.startsWith("upload:")) {
    // 格式: upload:85%:42/150 或 upload::42/150 或 upload:100%:0/0(秒传复用)
    const parts = text.split(":");
    const pctRaw = parts[1] || "";
    const timePair = (parts[2] || "").split("/");
    const upElapsed = Number(timePair[0] || elapsedSec);
    const upLimit = Number(timePair[1] || uploadTimeoutSec);
    if (upLimit === 0 && pctRaw === "100%") {
      return {
        ...base,
        stage: "upload",
        stageLabel: "复用已上传参考图",
        percent: 100,
        detail: "同图秒传命中，已跳过重复上传",
        timeoutSec: uploadTimeoutSec,
      };
    }
    const pctMatch = pctRaw.match(/(\d{1,3})%/);
    const pct = pctMatch
      ? Math.min(100, Number(pctMatch[1]))
      : Math.min(95, Math.max(5, Math.round((upElapsed / Math.max(1, upLimit)) * 95)));
    return {
      ...base,
      stage: "upload",
      stageLabel: "上传并处理参考图",
      percent: pct,
      detail: `已耗时 ${upElapsed}s / 截断上限 ${upLimit}s`,
      timeoutSec: upLimit,
    };
  }
  if (text.startsWith("attach:")) {
    return { ...base, stage: "attach", stageLabel: "挂载参考图到输入框", percent: 18, detail: `挂载参考图 ${text.slice(7)}` };
  }
  if (text.startsWith("prompt:")) {
    return { ...base, stage: "prompt", stageLabel: "写入提示词并校验", percent: 24, detail: text.slice(7) || "校验提示词已完整写入" };
  }
  if (text.startsWith("stream:")) {
    // 格式: stream:sentOrDone/total:p1,p2,p3:elapsed/limit[:action][:triggeredCount]
    const parts = text.split(":");
    const [doneStr, totalStr] = (parts[1] || `0/${variants}`).split("/");
    const doneCount = Math.max(0, Number(doneStr || 0));
    const totalCount = Math.max(1, Number(totalStr || variants || 1));
    const pctList = (parts[2] || "")
      .split(",")
      .map((s) => Number(String(s).replace(/[^\d]/g, "")))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
    const [genElStr, genLimStr] = (parts[3] || `${elapsedSec}/${imageTimeoutSec}`).split("/");
    const genElapsed = Number(genElStr || elapsedSec);
    const genLimit = Number(genLimStr || imageTimeoutSec);
    const action = parts[4] || "";
    const parsedTriggered = parts[5] !== undefined && parts[5] !== "" ? Number(parts[5]) : NaN;
    const triggeredCount = Number.isFinite(parsedTriggered) ? Math.max(doneCount, Math.min(totalCount, parsedTriggered)) : doneCount;
    const inFlightDownloads = Math.max(0, triggeredCount - doneCount);

    const items = [];
    for (let i = 0; i < totalCount; i++) {
      if (i < doneCount) {
        items.push({ index: i + 1, percent: 100, status: "done" });
      } else if (i < triggeredCount || action === `downloading-${i + 1}`) {
        items.push({ index: i + 1, percent: 95, status: "downloading" });
      } else {
        const p = pctList[i - triggeredCount];
        items.push({
          index: i + 1,
          percent: Number.isFinite(p) ? p : 0,
          status: Number.isFinite(p) ? "running" : "pending",
        });
      }
    }
    const avg = Math.round(items.reduce((acc, it) => acc + it.percent, 0) / items.length);
    let stageLabel = totalCount > 1 ? `Flow 流式出图中 (x${totalCount})` : "Flow 实时生图中";
    let detail = `已回传 ${doneCount} / ${totalCount} 张 · 已耗时 ${genElapsed}s / 上限 ${genLimit}s`;
    if (inFlightDownloads > 0) {
      stageLabel = `并行 2K 下载中（已触发 ${triggeredCount}/${totalCount} · 已回传 ${doneCount}/${totalCount}）`;
      detail = `${inFlightDownloads} 张正在并行放大下载，谁先落盘立刻回传 · 已耗时 ${genElapsed}s`;
    } else if (action.startsWith("trigger-")) {
      stageLabel = `已触发并行下载 ${triggeredCount} / ${totalCount} 张`;
      detail = `已回传 ${doneCount} / ${totalCount} 张，继续监控其余卡片 · 已耗时 ${genElapsed}s`;
    } else if (action.startsWith("downloading-")) {
      const n = action.slice("downloading-".length);
      stageLabel = `边出边下 · 正在下载第 ${n} / ${totalCount} 张`;
      detail = `已回传 ${doneCount} 张，第 ${n} 张下载完将立即返回 · 已耗时 ${genElapsed}s`;
    } else if (action.startsWith("sent-")) {
      stageLabel = `已流式回传 ${doneCount} / ${totalCount} 张`;
      detail = doneCount < totalCount
        ? `第 ${doneCount} 张已返回软件，继续等待其余 ${totalCount - doneCount} 张 · 已耗时 ${genElapsed}s`
        : `全部 ${totalCount} 张已回传 · 已耗时 ${genElapsed}s`;
    } else if (action === "retrigger") {
      stageLabel = `正在补点缺失卡片（已回传 ${doneCount}/${totalCount}）`;
      detail = `检测到部分并行下载耗时过长，已自动补触发一次 · 已耗时 ${genElapsed}s`;
    } else if (action === "retrying") {
      stageLabel = "Flow 部分卡片重试中";
    }
    return {
      ...base,
      stage: inFlightDownloads > 0 ? "download" : "generating",
      stageLabel,
      percent: Math.max(2, Math.min(99, avg)),
      detail,
      timeoutSec: genLimit,
      triggeredCount,
      doneCount,
      items,
    };
  }
  if (text.startsWith("gen:")) {
    // 格式: gen:done/total:42%,58%,65%:elapsed/limit
    const parts = text.split(":");
    const [doneStr, totalStr] = (parts[1] || `0/${variants}`).split("/");
    const doneCount = Math.max(0, Number(doneStr || 0));
    const totalCount = Math.max(1, Number(totalStr || variants || 1));
    const pctList = (parts[2] || "")
      .split(",")
      .map((s) => Number(String(s).replace(/[^\d]/g, "")))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
    const [genElStr, genLimStr] = (parts[3] || `${elapsedSec}/${imageTimeoutSec}`).split("/");
    const genElapsed = Number(genElStr || elapsedSec);
    const genLimit = Number(genLimStr || imageTimeoutSec);

    const items = [];
    for (let i = 0; i < totalCount; i++) {
      if (i < doneCount) {
        items.push({ index: i + 1, percent: 100, status: "done" });
      } else {
        const p = pctList[i - doneCount];
        items.push({
          index: i + 1,
          percent: Number.isFinite(p) ? p : 0,
          status: Number.isFinite(p) ? "running" : "pending",
        });
      }
    }
    const avg = Math.round(items.reduce((acc, it) => acc + it.percent, 0) / items.length);
    return {
      ...base,
      stage: "generating",
      stageLabel: totalCount > 1 ? `Flow 实时生图中 (x${totalCount})` : "Flow 实时生图中",
      percent: Math.max(2, Math.min(99, avg)),
      detail: `已完成 ${doneCount} / ${totalCount} 张 · 已耗时 ${genElapsed}s / 上限 ${genLimit}s`,
      timeoutSec: genLimit,
      items,
    };
  }
  if (text.startsWith("download:")) {
    const [curStr, totStr] = text.slice(9).split("/");
    const cur = Math.max(0, Number(curStr || 0));
    const tot = Math.max(1, Number(totStr || variants || 1));
    const pct = Math.min(99, 88 + Math.round((cur / tot) * 11));
    return {
      ...base,
      stage: "download",
      stageLabel: "下载成品图中",
      percent: pct,
      detail: `正在下载第 ${Math.min(cur, tot)} / ${tot} 张成品图`,
    };
  }
  // 兜底解析上游原始百分比（例如 "42%, 55%" 或 "Flow failed, retrying"）
  const nums = [...text.matchAll(/(\d{1,3})%/g)].map((m) => Math.min(100, Number(m[1])));
  if (nums.length) {
    const items = nums.slice(0, variants).map((p, idx) => ({ index: idx + 1, percent: p, status: p >= 100 ? "done" : "running" }));
    const avg = Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
    return {
      ...base,
      stage: "generating",
      stageLabel: "Flow 实时生图中",
      percent: avg,
      detail: `已耗时 ${elapsedSec}s / 上限 ${imageTimeoutSec}s`,
      items,
    };
  }
  return { ...base, stage: "running", stageLabel: text.includes("retrying") ? "Flow 自动重试中" : "Flow 处理中", percent: 35, detail: text };
}

async function syncLiveFlowProgress() {
  const flowBatches = [...runningBatches.values()].filter((b) => b.engine === "Google Flow" && b.jobId);
  if (!flowBatches.length) return;
  const now = Date.now();
  if (now - lastProgressPollAt < 400) return;
  lastProgressPollAt = now;
  try {
    const st = await callFlowApi("status", { detailed: false });
    const jobs = Array.isArray(st?.jobs) ? st.jobs : [];
    const pacing = st?.pacing || "";
    for (const b of flowBatches) {
      const j = jobs.find((x) => x.id === b.jobId);
      if (j?.progress) {
        b.progress = parseFlowProgress(j.progress, b.variants, b.startedAt, b.uploadTimeoutSec, b.imageTimeoutSec);
      } else if (j?.status === "queued" && pacing) {
        b.progress = parsePacingProgress(pacing, b.variants, b.startedAt, b.imageTimeoutSec);
      }
    }
  } catch {
    // ignore transient poll error
  }
}

function buildLiveProgressSnapshot() {
  const active = [...runningBatches.values()].sort((a, b) => a.startedAt - b.startedAt);
  if (active.length > 0) {
    const b = active[0];
    const elapsedSec = Math.max(0, Math.round((Date.now() - b.startedAt) / 1000));
    const prog = b.progress || parseFlowProgress("", b.variants, b.startedAt, b.uploadTimeoutSec, b.imageTimeoutSec);
    return {
      active: true,
      batchId: b.id,
      engine: b.engine || "Google Flow",
      model: b.model || "",
      variants: b.variants || 1,
      queueDepth: active.length + pendingBatches.size,
      elapsedSec,
      uploadTimeoutSec: b.uploadTimeoutSec || config.uploadTimeoutSeconds || 150,
      imageTimeoutSec: b.imageTimeoutSec || config.waitTimeoutSeconds || 360,
      ...prog,
    };
  }
  if (lastCompletedProgress && Date.now() - lastCompletedProgress.completedAt < 10_000) {
    return lastCompletedProgress;
  }
  return { active: false };
}

// 仅检查独立浏览器持久化配置目录与会话库文件是否存在（不读取/不解密 Cookie 内容），
// 用于向用户直观展示：本机是否已存有 Flow 登录凭证（下次打开是否自动免登）
function inspectLocalLoginProfile(flowState = {}) {
  const profileDir = join(FLOW_HOME, "chrome-profile");
  const hasProfileDir = existsSync(profileDir);
  const candidates = [
    join(profileDir, "Default", "Network", "Cookies"),
    join(profileDir, "Default", "Cookies"),
  ];
  let cookiesBytes = 0;
  let hasCookiesDb = false;
  for (const p of candidates) {
    if (existsSync(p)) {
      hasCookiesDb = true;
      try {
        cookiesBytes = Math.max(cookiesBytes, statSync(p).size || 0);
      } catch {
        // ignore
      }
    }
  }
  const signedNow = Boolean(flowState?.signedIn || flowState?.geminiSignedIn);
  const tierKnown = Boolean(accountState?.tier && accountState.tier !== "unknown");
  // 空刚初始化的浏览器 Cookies 库约 20~36 KB；完成 Google 登录后通常 > 44 KB，或已有实时登录/档位记录
  const hasCredential = signedNow || (hasCookiesDb && (tierKnown || cookiesBytes >= 44 * 1024));
  return {
    hasProfileDir,
    hasCookiesDb,
    hasCredential,
    cookiesKb: Math.round(cookiesBytes / 1024),
  };
}

function getInFlightImageCount() {
  let n = getGeminiWebInFlightCount();
  for (const b of pendingBatches.values()) n += b.totalImages;
  for (const b of runningBatches.values()) {
    if (b.engine === "Google Flow") n += b.variants;
  }
  return n;
}

class BridgeHttpError extends Error {
  constructor(statusCode, message, type = "flow_bridge_error") {
    super(message);
    this.statusCode = statusCode;
    this.type = type;
  }
}

function log(level, msg, extra) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : "";
  const line = `[${ts}] [${level}] ${msg}${suffix}`;
  recentLogs.push(line);
  if (recentLogs.length > 80) recentLogs = recentLogs.slice(-80);
  console.log(line);
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [${level}] ${msg}${suffix}\n`, "utf8");
  } catch {
    // ignore
  }
}

function stripAnsi(s) {
  return String(s || "").replace(/\u001b\[[0-9;]*m/g, "");
}

function sanitizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, "http://127.0.0.1");
    if (u.searchParams.has("key")) u.searchParams.set("key", "***");
    if (u.searchParams.has("token")) u.searchParams.set("token", "***");
    return u.pathname + (u.search ? u.search : "");
  } catch {
    return String(rawUrl || "/");
  }
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, status, data) {
  setCors(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 100 * 1024 * 1024) {
  return new Promise((ok, fail) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new BridgeHttpError(413, "请求体超过 100MB 限制"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

function inspectImageBuffer(buf) {
  if (!buf || buf.length < 16) return { mime: "image/png", ext: ".png", width: null, height: null };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      mime: "image/png",
      ext: ".png",
      width: buf.length >= 24 ? buf.readUInt32BE(16) : null,
      height: buf.length >= 24 ? buf.readUInt32BE(20) : null,
    };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    let width = null;
    let height = null;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (offset + 9 < buf.length) {
          height = buf.readUInt16BE(offset + 5);
          width = buf.readUInt16BE(offset + 7);
        }
        break;
      }
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
    return { mime: "image/jpeg", ext: ".jpg", width, height };
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    let width = null;
    let height = null;
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      width = 1 + buf.readUIntLE(24, 3);
      height = 1 + buf.readUIntLE(27, 3);
    } else if (chunk === "VP8 " && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L" && buf.length >= 25) {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      width = 1 + (((b1 & 0x3f) << 8) | b0);
      height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    }
    return { mime: "image/webp", ext: ".webp", width, height };
  }
  return { mime: "image/png", ext: ".png", width: null, height: null };
}

function mapRatioToNB3(ratio) {
  if (!ratio || !Number.isFinite(ratio) || ratio <= 0) return "1:1";
  let best = NB3_ASPECTS[0];
  let minDiff = Infinity;
  for (const item of NB3_ASPECTS) {
    const diff = Math.abs(Math.log(ratio / item.value));
    if (diff < minDiff) {
      minDiff = diff;
      best = item;
    }
  }
  return best.label;
}

function parseAspectRatio(input, fallbackWidth, fallbackHeight) {
  if (typeof input === "string" && input.trim()) {
    const s = input.trim();
    const exact = NB3_ASPECTS.find((a) => a.label === s);
    if (exact) return exact.label;
    const mColon = s.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
    if (mColon) return mapRatioToNB3(Number(mColon[1]) / Number(mColon[2]));
    const mSize = s.match(/^(\d+)\s*[xX×]\s*(\d+)$/);
    if (mSize) return mapRatioToNB3(Number(mSize[1]) / Number(mSize[2]));
  }
  if (fallbackWidth && fallbackHeight) return mapRatioToNB3(fallbackWidth / fallbackHeight);
  return undefined;
}

function resolveDownloadQuality(imageSize, qualityHint) {
  const s = String(imageSize || qualityHint || "").toUpperCase();
  if (s === "1K" || s === "ORIGINAL" || s === "STANDARD" || s === "LOW") return "original";
  if (s === "8K" || s === "UPSCALED_8K") return "upscaled_8k";
  if (s === "4K" || s === "UPSCALED_4K") return "upscaled_4k";
  if (s === "2K" || s === "HD" || s === "HIGH" || s === "UPSCALED") return "upscaled";
  return config.defaultDownloadQuality || "upscaled";
}

function sanitizeFlowPrompt(raw) {
  return String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function cleanupOldRefs(forceAll = false) {
  let removed = 0;
  try {
    const cutoff = forceAll ? Infinity : Date.now() - 24 * 3600 * 1000;
    for (const name of readdirSync(REF_DIR)) {
      const full = join(REF_DIR, name);
      if (forceAll || statSync(full).mtimeMs < cutoff) {
        unlinkSync(full);
        removed++;
      }
    }
  } catch {
    // ignore
  }
  return removed;
}

async function saveRefImageBuffer(rawBuf, mimeHint, prefix = "ref") {
  const origMeta = inspectImageBuffer(rawBuf);
  const origHash = createHash("sha256").update(rawBuf).digest("hex").slice(0, 16);
  let buf = rawBuf;
  let meta = origMeta;

  if (config.optimizeLargeRefImages !== false && origMeta.ext === ".png" && rawBuf.length > 3 * 1024 * 1024) {
    const opt = await optimizeLargeRefImage(rawBuf, origMeta, origHash, { enabled: true });
    if (opt.optimized) {
      buf = opt.buf;
      meta = { mime: opt.mime, ext: opt.ext, width: opt.width, height: opt.height };
      if (!opt.fromCache) {
        const mbFrom = (opt.origBytes / 1048576).toFixed(2);
        const mbTo = (opt.finalBytes / 1048576).toFixed(2);
        log("INFO", `超大参考图已自动轻量化：${mbFrom} MB PNG → ${mbTo} MB 高清 JPG（${opt.width || "?"}×${opt.height || "?"}，耗时 ${opt.elapsedMs}ms）`);
      }
    } else if (opt.reason === "alpha_preserved" && !opt.fromCache) {
      log("INFO", `检测到参考图含真实透明通道，已保留原始 PNG（${(rawBuf.length / 1048576).toFixed(2)} MB）`);
    }
  }

  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const ext =
    meta.ext ||
    (mimeHint?.includes("jpeg") || mimeHint?.includes("jpg")
      ? ".jpg"
      : mimeHint?.includes("webp")
        ? ".webp"
        : ".png");
  const filePath = join(REF_DIR, `${prefix}-${hash}${ext}`);
  if (!existsSync(filePath)) writeFileSync(filePath, buf);
  return { filePath, hash, ...meta };
}

async function saveRefImageFromData(base64OrUrl, mimeHint) {
  let buf;
  if (/^https?:\/\//i.test(base64OrUrl)) {
    const r = await fetch(base64OrUrl, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`Failed to fetch reference image URL: HTTP ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
  } else {
    const cleaned = base64OrUrl.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
    buf = Buffer.from(cleaned, "base64");
  }
  return saveRefImageBuffer(buf, mimeHint, "ref");
}

function parseMultipart(bodyBuf, contentType) {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) throw new Error("Missing multipart boundary");
  const boundaryBuf = Buffer.from("--" + (m[1] || m[2]));
  const fields = {};
  const files = [];
  let pos = bodyBuf.indexOf(boundaryBuf);
  while (pos !== -1) {
    pos += boundaryBuf.length;
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    const nextPos = bodyBuf.indexOf(boundaryBuf, pos);
    if (nextPos === -1) break;
    let partEnd = nextPos;
    if (bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) partEnd -= 2;
    const headerEnd = bodyBuf.indexOf(Buffer.from("\r\n\r\n"), pos);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerStr = bodyBuf.subarray(pos, headerEnd).toString("utf8");
      const content = bodyBuf.subarray(headerEnd + 4, partEnd);
      const nameMatch = headerStr.match(/name="([^"]+)"/i);
      const fileMatch = headerStr.match(/filename="([^"]*)"/i);
      const typeMatch = headerStr.match(/content-type:\s*([^\r\n]+)/i);
      const fieldName = nameMatch?.[1];
      if (fieldName) {
        if (fileMatch) {
          files.push({
            field: fieldName,
            filename: fileMatch[1],
            contentType: typeMatch?.[1]?.trim() || "application/octet-stream",
            data: content,
          });
        } else {
          fields[fieldName] = content.toString("utf8");
        }
      }
    }
    pos = nextPos;
  }
  return { fields, files };
}

// ---------- flow-mcp 通信与浏览器唤醒 ----------

async function isFlowMcpAlive() {
  try {
    const r = await fetch(`${FLOW_BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
    const data = await r.json();
    if (data?.name !== "flow-mcp") return false;
    // 在常规运行模式下（非单测自定义 mock），校验必须是 FlowBridge 增强内核，绝不静默连错外部旧版
    if (!process.env.FLOW_MCP_HOME && data?.flavor !== "flowbridge") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function isCdpAlive() {
  try {
    const r = await fetch(`${CDP_BASE}/json/version`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

function getFlowToken() {
  if (!existsSync(TOKEN_FILE)) {
    throw new Error(`未找到 flow-mcp token 文件（${TOKEN_FILE}），请确认 Flow 内核已启动。`);
  }
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

async function callFlowApi(method, body = {}) {
  if (!(await isFlowMcpAlive())) {
    throw new Error(`Flow 内核服务未在 ${FLOW_BASE} 运行，请右键托盘选择「重启后台服务」。`);
  }
  const token = getFlowToken();
  const r = await fetch(`${FLOW_BASE}/api/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-flow-token": token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await r.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  if (!r.ok) {
    throw new Error(parsed?.error || `flow-mcp /api/${method} HTTP ${r.status}`);
  }
  return parsed;
}

async function bringFlowBrowserToFront() {
  if (await isCdpAlive()) {
    try {
      const list = await (await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
      const page =
        list.find((t) => t.type === "page" && /flow\.google\.com|labs\.google/i.test(t.url)) ||
        list.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((ok, fail) => {
          ws.onopen = ok;
          ws.onerror = fail;
        });
        let id = 1;
        const send = (method, params = {}) =>
          new Promise((ok, fail) => {
            const myId = id++;
            const onMsg = (ev) => {
              const d = JSON.parse(ev.data);
              if (d.id === myId) {
                ws.removeEventListener("message", onMsg);
                d.error ? fail(new Error(d.error.message)) : ok(d.result);
              }
            };
            ws.addEventListener("message", onMsg);
            ws.send(JSON.stringify({ id: myId, method, params }));
          });
        const win = await send("Browser.getWindowForTarget", { targetId: page.id }).catch(() => null);
        if (win?.windowId != null) {
          await send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "normal" } }).catch(() => {});
        }
        await send("Page.bringToFront").catch(() => {});
        ws.close();
        return { mode: "focused", url: page.url };
      }
    } catch {
      // fallback
    }
  }
  const browser = resolveBestBrowser(config.customBrowserPath);
  if (!browser) throw new Error("未在电脑上检测到 Chrome、Edge 或 Brave 浏览器。");
  const loginScript = join(FLOW_MCP_DIR, "dist", "login.js");
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, [loginScript], {
      windowsHide: true,
      env: { ...process.env, FLOW_MCP_CHROME: browser.path, FLOW_MCP_CDP_PORT: String(CDP_PORT) },
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("exit", (code) => (code === 0 ? ok() : fail(new Error(stderr.trim() || `login.js exit ${code}`))));
    child.on("error", fail);
  });
  return { mode: "launched", browser: browser.name };
}

async function openGeminiWebBrowser() {
  if (!(await isCdpAlive())) {
    await bringFlowBrowserToFront();
    for (let i = 0; i < 15; i++) {
      if (await isCdpAlive()) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (!(await isCdpAlive())) {
    throw new Error("未能连接到独立浏览器，请先确认已安装 Chrome / Edge / Brave 浏览器。");
  }
  const [verRes, listRes] = await Promise.all([
    fetch(`${CDP_BASE}/json/version`, { signal: AbortSignal.timeout(3000) }),
    fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(3000) }),
  ]);
  const ver = await verRes.json();
  const list = await listRes.json();
  const existing = (Array.isArray(list) ? list : []).find((t) => t.type === "page" && /gemini\.google\.com/i.test(t.url || ""));

  const wsUrl = existing?.webSocketDebuggerUrl || ver?.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error("无法获取独立浏览器调试地址。");

  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = fail;
  });
  let id = 1;
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const myId = id++;
      const onMsg = (ev) => {
        const d = JSON.parse(ev.data);
        if (d.id === myId) {
          ws.removeEventListener("message", onMsg);
          d.error ? fail(new Error(d.error.message)) : ok(d.result);
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
  try {
    if (existing) {
      const win = await send("Browser.getWindowForTarget", { targetId: existing.id }).catch(() => null);
      if (win?.windowId != null) {
        await send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "normal" } }).catch(() => {});
      }
      await send("Page.bringToFront").catch(() => {});
      return { mode: "focused", url: existing.url };
    }
    const created = await send("Target.createTarget", { url: "https://gemini.google.com/image?hl=en" });
    const targetId = created?.targetId;
    if (targetId) {
      const win = await send("Browser.getWindowForTarget", { targetId }).catch(() => null);
      if (win?.windowId != null) {
        await send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "normal" } }).catch(() => {});
      }
      await send("Target.activateTarget", { targetId }).catch(() => {});
    }
    return { mode: "created", url: "https://gemini.google.com/image?hl=en" };
  } finally {
    try { ws.close(); } catch {}
  }
}

async function refreshAccountTier(manual = false) {
  if (accountDetectInFlight) return accountDetectInFlight;
  if (getInFlightImageCount() > 0 || runningBatches.size > 0 || pendingBatches.size > 0) {
    if (manual) throw new Error("当前正在出图，请等待当前批次完成后再重新检测账号档位。");
    return accountState;
  }
  const now = Date.now();
  if (!manual && now - lastAccountDetectAttempt < 60_000) return accountState;
  lastAccountDetectAttempt = now;

  accountDetectInFlight = (async () => {
    try {
      const detected = await detectFlowAccountTierViaCdp(CDP_PORT);
      const prevTier = accountState.tier;
      accountState = detected;
      log("INFO", `已自动识别 Google Flow 账号档位: ${detected.spec.label}`, {
        tier: detected.tier,
        credits: detected.creditsRemaining,
        maxRes: detected.spec.maxResolutionLabel,
      });
      // 如果识别到的会员权限不支持当前所选的 4K/8K，自动收敛到允许的最高画质
      const check = enforceTierQuality(config.defaultDownloadQuality, detected.tier);
      if (check.downgraded) {
        config = saveConfig({ defaultDownloadQuality: check.quality });
        log("WARN", check.reason);
      } else if (prevTier !== "ultra" && detected.tier === "ultra") {
        log("INFO", "已检测到 Google AI Ultra 会员：面板已自动解锁 4K / 8K 超分档位！");
      }
      return detected;
    } catch (err) {
      if (manual) throw err;
      log("WARN", `自动探测账号会员档位暂未成功: ${err instanceof Error ? err.message : String(err)}`);
      return accountState;
    } finally {
      accountDetectInFlight = null;
    }
  })();
  return accountDetectInFlight;
}

async function refreshGeminiUsage(manual = false) {
  if (geminiUsageInFlight) return geminiUsageInFlight;
  if (getInFlightImageCount() > 0 || runningBatches.size > 0 || pendingBatches.size > 0) {
    if (manual) throw new Error("当前正在出图，请等待当前批次完成后再刷新 Gemini 网页版用量。");
    return geminiUsageState;
  }
  const now = Date.now();
  if (!manual && now - lastGeminiUsageAttempt < 90_000) return geminiUsageState;
  lastGeminiUsageAttempt = now;

  geminiUsageInFlight = (async () => {
    try {
      const detected = await fetchGeminiWebUsageViaCdp(CDP_PORT);
      geminiUsageState = detected;
      if (detected.available) {
        log("INFO", "已同步 Gemini 网页版实时用量", {
          currentPercent: detected.currentPercent,
          weeklyPercent: detected.weeklyPercent,
          watermarkOff: detected.watermarkOff,
        });
      }
      return detected;
    } catch (err) {
      if (manual) throw err;
      log("WARN", `读取 Gemini 网页版实时用量暂未成功: ${err instanceof Error ? err.message : String(err)}`);
      return geminiUsageState;
    } finally {
      geminiUsageInFlight = null;
    }
  })();
  return geminiUsageInFlight;
}

async function probeFlowQuick(force = false) {
  if (!force && Date.now() - lastFlowProbe.checkedAt < 2500) return lastFlowProbe.flow;
  if (!(await isFlowMcpAlive())) {
    lastFlowProbe = { checkedAt: Date.now(), flow: { browserOpen: false } };
    return lastFlowProbe.flow;
  }
  if (!(await isCdpAlive())) {
    lastDialogScan = { checkedAt: 0, dialogs: [] };
    lastFlowProbe = {
      checkedAt: Date.now(),
      flow: {
        browserOpen: false,
        signedIn: false,
        inProject: false,
        url: "",
        pendingDialogs: [],
        geminiTabOpen: false,
        geminiSignedIn: false,
        geminiSharedLogin: false,
      },
    };
    return lastFlowProbe.flow;
  }
  try {
    const list = await (await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
    const pages = Array.isArray(list) ? list.filter((t) => t.type === "page") : [];
    // 若浏览器进程仅残留在系统后台但所有可见标签页已关闭，也判定为未打开浏览器
    if (pages.length === 0) {
      lastDialogScan = { checkedAt: 0, dialogs: [] };
      lastFlowProbe = {
        checkedAt: Date.now(),
        flow: {
          browserOpen: false,
          signedIn: false,
          inProject: false,
          url: "",
          pendingDialogs: [],
          geminiTabOpen: false,
          geminiSignedIn: false,
          geminiSharedLogin: false,
        },
      };
      return lastFlowProbe.flow;
    }
    const page = pages.find((t) => /flow\.google\.com|labs\.google/i.test(t.url || ""));
    const geminiPage = pages.find((t) => /gemini\.google\.com/i.test(t.url || ""));
    const url = page?.url || "";
    const isAbout = /\/about\b/i.test(url) || /accounts\.google\.com/i.test(url);
    const inProject = /\/project\//i.test(url);
    const signedIn = Boolean(page) && !isAbout;
    // 只读检测独立浏览器中是否已有 Gemini 标签页（绝不主动新建或访问任何 Gemini 页面）
    const geminiTabOpen = Boolean(geminiPage);
    const geminiSignedIn = geminiTabOpen && !/accounts\.google\.com/i.test(geminiPage.url || "");
    const geminiSharedLogin = !geminiTabOpen && signedIn;

    // 协议弹窗 DOM 扫描单独 10s 节流，绝不拖慢每 2.5s 的浏览器开关实时感知
    let pendingDialogs = lastDialogScan.dialogs || [];
    const needDialogScan = force || Date.now() - lastDialogScan.checkedAt >= 10_000;
    if (!signedIn) {
      pendingDialogs = [];
      lastDialogScan = { checkedAt: 0, dialogs: [] };
    } else if (needDialogScan && getInFlightImageCount() === 0) {
      const scan = await inspectFlowDialogsViaCdp(CDP_PORT);
      if (scan.checked) {
        pendingDialogs = scan.dialogs || [];
        lastDialogScan = { checkedAt: Date.now(), dialogs: pendingDialogs };
      }
    }
    lastFlowProbe = {
      checkedAt: Date.now(),
      flow: {
        browserOpen: true,
        signedIn,
        inProject,
        url,
        pendingDialogs,
        geminiTabOpen,
        geminiSignedIn,
        geminiSharedLogin,
      },
    };

    // 首次登录进项目（且页面无阻挡协议弹窗、缓存超 30 分钟）且队列空闲时，后台仅静默读取 Flow 账号会员档位
    // 严格遵守：不使用 Gemini 时绝不在后台调出或访问任何 Gemini 网页
    const stale = !accountState.detectedAt || Date.now() - Date.parse(accountState.detectedAt) > 30 * 60_000;
    if (signedIn && inProject && pendingDialogs.length === 0 && (accountState.tier === "unknown" || stale) && getInFlightImageCount() === 0) {
      refreshAccountTier(false).catch(() => {});
    }

    return lastFlowProbe.flow;
  } catch (err) {
    lastDialogScan = { checkedAt: 0, dialogs: [] };
    lastFlowProbe = {
      checkedAt: Date.now(),
      flow: {
        browserOpen: false,
        signedIn: false,
        inProject: false,
        url: "",
        pendingDialogs: [],
        geminiTabOpen: false,
        geminiSignedIn: false,
        geminiSharedLogin: false,
        error: err instanceof Error ? err.message : String(err),
      },
    };
    return lastFlowProbe.flow;
  }
}

async function ensureFlowSignedInAndProject(excludeBatchId = null) {
  // 当已有其他 Flow 批次在跑图时跳过 DOM 检查，避免多并发抢占浏览器焦点
  if ([...runningBatches.values()].some((b) => b.engine === "Google Flow" && b.id !== excludeBatchId)) return;
  const st = await callFlowApi("status", { detailed: false });
  const flow = st?.flow || {};
  const url = String(flow.url || "");
  if (!flow.signedIn || /\/about\b/i.test(url) || /accounts\.google\.com/i.test(url)) {
    throw new Error(
      "独立 Flow 浏览器尚未登录：请打开 FlowBridge 面板，点击「打开 Flow 登录（推荐）」完成 Google 登录并进入项目。",
    );
  }
  if (!flow.inProject) {
    log("INFO", "Flow 已登录但未进项目，自动创建项目...", { project: config.flowProjectName });
    await callFlowApi("new_project", { title: config.flowProjectName || "FlowBridgeNB3" });
  }
  // 生图前自动检查并清理可能阻挡操作的 Flow 协议/欢迎弹窗；无法自动处理的立刻置顶浏览器提醒
  const preCheck = await resolveFlowDialogsViaCdp(CDP_PORT).catch(() => null);
  if (preCheck?.dismissed?.length) {
    log("INFO", `生图前已自动点掉 ${preCheck.dismissed.length} 个 Flow 协议/引导弹窗`, { dismissed: preCheck.dismissed });
  }
  if (preCheck && !preCheck.clean && preCheck.remaining?.length) {
    await bringFlowBrowserToFront().catch(() => {});
    const titles = preCheck.remaining.map((d) => d.title).join(" / ");
    throw new Error(`检测到 Google Flow 存在需要手动确认的协议弹窗（${titles}），已自动为你弹出独立 Flow 浏览器，请点完同意后再重试。`);
  }
}

async function executeFlowBatch({
  prompt,
  refFiles = [],
  refMeta = [],
  aspectRatio,
  downloadQuality,
  thinkingLevel = "",
  flowModel = "Nano Banana 3",
  clientModel = "",
  requestedAspectRaw = "",
  requestedSizeRaw = "",
  variants = 1,
  onImageReady = null,
}) {
  cleanupOldRefs(false);

  const safeVariants = Math.max(1, Math.min(MAX_FLOW_CONCURRENCY, variants));
  const refs = refFiles.slice(0, 3);
  if (refFiles.length > 3) {
    log("WARN", `收到 ${refFiles.length} 张参考图，Flow 最多支持 3 张，已保留前 3 张`);
  }

  // 按账号会员权限自动限制/降级分辨率档位（Ultra 全解锁，Pro/Plus/Free 最高 2K）
  const requestedQ = downloadQuality || config.defaultDownloadQuality || "upscaled";
  const qualityCheck = enforceTierQuality(requestedQ, accountState.tier);
  if (qualityCheck.downgraded) {
    log("WARN", qualityCheck.reason);
  }
  const finalQuality = qualityCheck.quality;
  const finalThinkingLevel = resolveThinkingLevel(thinkingLevel, config.thinkingLevel || "High");
  // 按画质与会员档位联动 Nano Banana 3 的原生 Image resolution 开关（1k / 2k）：
  // - 1K 原生或 Free 账号 -> 网页选 1k（Free 的 2K 放大在下载菜单选 2K Upscaled）
  // - Plus / Pro / Ultra 选 2K 原生或 4K/8K 放大 -> 网页直接选 2k 原生起步，提速且画质更扎实
  const nativeImageResolution =
    finalQuality === "original" || accountState.tier === "free" ? "1k" : "2k";

  // 若选中 Nano Banana 2 Lite，自动确保比例落在 5 种经典比例内
  const aspectCheck = clampAspectForModel(aspectRatio, flowModel);
  if (aspectCheck.downgradedNote) {
    log("WARN", aspectCheck.downgradedNote);
  }
  const finalAspect = aspectCheck.aspectRatio;

  const uploadTimeoutSec = Math.max(30, Number(config.uploadTimeoutSeconds ?? 150));
  const imageTimeoutSec = Math.max(60, Number(config.waitTimeoutSeconds ?? 360));
  const scene = {
    type: "image",
    model: flowModel,
    prompt,
    max_credits: 0,
    retries: 1,
    download_quality: finalQuality,
    image_resolution: nativeImageResolution,
    thinking_level: finalThinkingLevel,
    upload_timeout_seconds: uploadTimeoutSec,
    image_timeout_seconds: imageTimeoutSec,
    skip_rename: true,
  };
  if (finalAspect) scene.aspect_ratio = finalAspect;
  if (refs.length > 0) scene.reference_images = refs;
  if (safeVariants > 1) scene.variants = safeVariants;

  const refDims = refMeta
    .slice(0, 3)
    .map((m) => (m?.width && m?.height ? `${m.width}×${m.height}` : "未知"))
    .join(", ");

  const batchId = randomBytes(3).toString("hex");
  const startMs = Date.now();
  const batchRec = {
    id: batchId,
    jobId: null,
    engine: "Google Flow",
    startedAt: startMs,
    variants: safeVariants,
    model: flowModel,
    uploadTimeoutSec,
    imageTimeoutSec,
    progress: parseFlowProgress("setup:正在向 Flow 提交任务", safeVariants, startMs, uploadTimeoutSec, imageTimeoutSec),
    promptPreview: prompt.slice(0, 60),
  };
  // 同步注册到 runningBatches（早于一切 await），彻底消除 pending -> running 交接瞬间的并发计数空窗
  runningBatches.set(batchId, batchRec);

  try {
    await ensureFlowSignedInAndProject(batchId);

    log("INFO", `提交 Flow 任务 [${flowModel}] (x${safeVariants})`, {
      batchId,
      model: flowModel,
      clientModel: clientModel || "(默认)",
      variants: safeVariants,
      reqAspect: requestedAspectRaw || "(自动按参考图)",
      refDims: refDims || "无参考图",
      mappedAspect: finalAspect || "auto",
      quality: finalQuality,
      imageResolution: nativeImageResolution,
      thinkingLevel: flowModel === "Nano Banana 2 Lite" ? "N/A" : finalThinkingLevel,
      uploadTimeoutSec,
      imageTimeoutSec,
      promptLen: prompt.length,
    });

    const queued = await callFlowApi("generate", {
      project: config.flowProjectName || "FlowBridgeNB3",
      scenes: [scene],
    });
    const jobId = queued?.jobs?.[0]?.id;
    if (!jobId) throw new Error(`flow-mcp 未返回有效 job id: ${JSON.stringify(queued)}`);
    batchRec.jobId = jobId;

    // 网关总等待上限 = 上传截断 + 生图截断 + 队列与下载冗余，避免比自定义截断时间提前掐断
    const dynamicMaxMs = (uploadTimeoutSec + imageTimeoutSec + Math.max(0, runningBatches.size - 1) * 180 + safeVariants * 60 + 90) * 1000;
    const targetOutDir = getEffectiveOutputDir(config);
    const deliveredFiles = new Set();
    const deliveredImages = [];

    const ingestNewFiles = (rawFiles) => {
      for (const rawPath of rawFiles || []) {
        if (!rawPath || deliveredFiles.has(rawPath) || !existsSync(rawPath)) continue;
        deliveredFiles.add(rawPath);
        const finalPath = archiveImageToOutputDir(rawPath, targetOutDir, config.flowProjectName || "FlowBridgeNB3");
        const buf = readFileSync(finalPath);
        const meta = inspectImageBuffer(buf);
        const serveName = `${Date.now()}-${randomBytes(4).toString("hex")}${meta.ext}`;
        SERVED_FILES.set(serveName, finalPath);
        const img = {
          filePath: finalPath,
          serveName,
          mimeType: meta.mime,
          width: meta.width,
          height: meta.height,
          base64: buf.toString("base64"),
        };
        deliveredImages.push(img);
        // 每成功落盘一张即计入 Flow 今日统计并立即流式回调回传给客户端
        recordGeneratedImages({ modelName: flowModel, quality: finalQuality, images: [img] });
        log("INFO", `Flow 流式回传第 ${deliveredImages.length}/${safeVariants} 张 [${flowModel}]`, {
          batchId,
          elapsedSec: Math.round((Date.now() - startMs) / 1000),
          file: basename(finalPath),
          size: `${meta.width || "?"}x${meta.height || "?"}`,
        });
        if (typeof onImageReady === "function") {
          try {
            onImageReady(img, deliveredImages.length, safeVariants);
          } catch {
            // ignore slot callback error
          }
        }
      }
    };

    while (Date.now() - startMs < dynamicMaxMs) {
      const res = await callFlowApi("wait", {
        job_ids: [jobId],
        timeout_seconds: 5,
        known_files: deliveredFiles.size,
      });
      const job = res?.jobs?.[0];
      if (!job) throw new Error(`任务 ${jobId} 丢失`);
      if (job.progress) {
        batchRec.progress = parseFlowProgress(job.progress, safeVariants, startMs, uploadTimeoutSec, imageTimeoutSec);
      } else if (job.status === "queued" && res?.pacing) {
        batchRec.progress = parsePacingProgress(res.pacing, safeVariants, startMs, imageTimeoutSec);
      }
      // 一旦有新图片下载落盘，不等整批完成，立刻读取并回传给修图软件
      if (Array.isArray(job.files) && job.files.length > deliveredFiles.size) {
        ingestNewFiles(job.files);
      }
      if (job.status === "done") {
        ingestNewFiles(job.files || []);
        if (!deliveredImages.length) throw new Error(`任务 ${jobId} 完成但未找到落盘图片`);

        // 超过设定容量上限（默认 10 GB，最低不小于 1 GB）时自动按时间清理最旧出图
        const cleanRes = enforceOutputStorageLimit(config);
        if (cleanRes.cleanedCount > 0) {
          log("INFO", `出图目录超出 ${config.maxOutputStorageGb} GB 上限，已自动清理 ${cleanRes.cleanedCount} 张旧图（释放 ${cleanRes.freedMb} MB）`);
        }

        // 更新最近一次尺寸与模型全链路追踪记录
        const outDims = deliveredImages.map((i) => `${i.width || "?"}×${i.height || "?"}`).join(", ");
        lastSizeTrace = {
          time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
          engine: "Google Flow",
          clientModel: clientModel || "(未指定)",
          flowModel,
          requestedAspectRaw: requestedAspectRaw || "默认规格",
          requestedSizeRaw: requestedSizeRaw || "未指定（按面板默认）",
          refDimensions: refDims || "无参考图",
          mappedAspect: finalAspect || "auto",
          aspectDowngradedNote: aspectCheck.downgradedNote || "",
          qualityRequested: requestedQ,
          qualityApplied: finalQuality,
          thinkingLevel: flowModel === "Nano Banana 2 Lite" ? "" : finalThinkingLevel,
          qualityDowngradedNote: qualityCheck.reason || "",
          outputDimensions: outDims,
          variants: deliveredImages.length,
        };

        const elapsedSec = Math.round((Date.now() - startMs) / 1000);
        lastCompletedProgress = {
          active: true,
          completed: true,
          completedAt: Date.now(),
          batchId,
          engine: "Google Flow",
          model: flowModel,
          variants: deliveredImages.length,
          stage: "done",
          stageLabel: `本次出图已完成 (x${deliveredImages.length})`,
          percent: 100,
          detail: `共耗时 ${elapsedSec}s · 已逐张回传 ${deliveredImages.length} 张成品图`,
          elapsedSec,
          items: deliveredImages.map((_, idx) => ({ index: idx + 1, percent: 100, status: "done" })),
        };

        log("INFO", `Flow 批次全部完成 [${flowModel}] (x${deliveredImages.length})`, {
          batchId,
          elapsedSec,
          refDims: refDims || "无",
          mappedAspect: finalAspect || "auto",
          outputs: deliveredImages.map((i) => ({ file: basename(i.filePath), size: `${i.width}x${i.height}` })),
        });
        return deliveredImages;
      }
      if (job.status === "failed" || job.status === "cancelled") {
        if (deliveredImages.length > 0) {
          log("WARN", `Flow 批次部分完成（已成功回传 ${deliveredImages.length}/${safeVariants} 张），其余卡片失败: ${job.error || job.status}`);
          return deliveredImages;
        }
        throw new Error(job.error || `Flow 任务失败（status=${job.status}）`);
      }
    }
    if (deliveredImages.length > 0) {
      log("WARN", `等待剩余卡片超时，已成功回传 ${deliveredImages.length}/${safeVariants} 张`);
      return deliveredImages;
    }
    throw new Error(`等待 Flow 出图超时（超过 ${Math.round(dynamicMaxMs / 1000)} 秒）`);
  } finally {
    runningBatches.delete(batchId);
  }
}

async function executeGeminiWebBatch({
  prompt,
  refFiles = [],
  refMeta = [],
  aspectRatio,
  clientModel = "",
  requestedAspectRaw = "",
  requestedSizeRaw = "",
  variants = 1,
}) {
  cleanupOldRefs(false);
  // 若独立浏览器尚未打开，自动先拉起（与 Flow 共享登录态）
  if (!(await isCdpAlive())) {
    await bringFlowBrowserToFront();
  }
  // Gemini 网页版仅支持 1 并发，任何大于 1 的并发请求统一自动压为 1 张
  const rawVariants = Math.max(1, Number(variants || 1));
  if (rawVariants > 1) {
    concurrencyStats.clampedCount += rawVariants - 1;
    concurrencyStats.lastClampNote = `Gemini 网页版仅支持 1 并发，已自动将本次 ${rawVariants} 张请求压为 1 张`;
    log("WARN", concurrencyStats.lastClampNote);
  }
  const safeCount = 1;
  const targetOutDir = getEffectiveOutputDir(config);
  const mappedAspect = mapAspectToGeminiWeb(aspectRatio);
  const aspectDowngradedNote =
    aspectRatio && aspectRatio !== mappedAspect
      ? `Gemini 网页版已自动将规格 ${aspectRatio} 对齐为 ${mappedAspect}`
      : "";
  const refDims = refMeta
    .slice(0, 3)
    .map((m) => (m?.width && m?.height ? `${m.width}×${m.height}` : "未知"))
    .join(", ");

  const results = [];
  const gBatchId = "gem-" + randomBytes(3).toString("hex");
  const gStartMs = Date.now();
  const gTimeoutSec = Math.max(60, Number(config.waitTimeoutSeconds || 240));
  runningBatches.set(gBatchId, {
    id: gBatchId,
    jobId: null,
    engine: "Gemini 网页版",
    startedAt: gStartMs,
    variants: 1,
    model: "Gemini 网页版",
    uploadTimeoutSec: config.uploadTimeoutSeconds || 150,
    imageTimeoutSec: gTimeoutSec,
    progress: {
      stage: "generating",
      stageLabel: "Gemini 网页版生图中",
      percent: 35,
      detail: `已自动调出 Gemini 网页 · 单张串行处理中（上限 ${gTimeoutSec}s）`,
      elapsedSec: 0,
      timeoutSec: gTimeoutSec,
      items: [{ index: 1, percent: 35, status: "running" }],
    },
    promptPreview: prompt.slice(0, 60),
  });
  try {
    for (let i = 0; i < safeCount; i++) {
      const img = await generateViaGeminiWeb({
        cdpPort: CDP_PORT,
        prompt,
        refFiles: refFiles.slice(0, 3),
        aspectRatio: mappedAspect,
        outputDir: targetOutDir,
        timeoutSec: gTimeoutSec,
        inspectImageBuffer,
        onLog: log,
      });
      const serveName = `${Date.now()}-${randomBytes(4).toString("hex")}${inspectImageBuffer(Buffer.from(img.base64, "base64")).ext}`;
      SERVED_FILES.set(serveName, img.filePath);
      results.push({ ...img, serveName });
    }
    const gElapsed = Math.round((Date.now() - gStartMs) / 1000);
    lastCompletedProgress = {
      active: true,
      completed: true,
      completedAt: Date.now(),
      batchId: gBatchId,
      engine: "Gemini 网页版",
      model: "Gemini 网页版",
      variants: results.length,
      stage: "done",
      stageLabel: "Gemini 网页版出图完成",
      percent: 100,
      detail: `共耗时 ${gElapsed}s · 已回传 ${results.length} 张`,
      elapsedSec: gElapsed,
      items: [{ index: 1, percent: 100, status: "done" }],
    };
  } finally {
    runningBatches.delete(gBatchId);
  }

  recordGeminiGeneratedImages(results.length);

  const cleanRes = enforceOutputStorageLimit(config);
  if (cleanRes.cleanedCount > 0) {
    log("INFO", `出图目录超出 ${config.maxOutputStorageGb} GB 上限，已自动清理 ${cleanRes.cleanedCount} 张旧图（释放 ${cleanRes.freedMb} MB）`);
  }

  const outDims = results.map((i) => `${i.width || "?"}×${i.height || "?"}`).join(", ");
  lastSizeTrace = {
    time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    engine: "Gemini 网页版",
    clientModel: clientModel || "(未指定)",
    flowModel: "Gemini 网页版",
    requestedAspectRaw: requestedAspectRaw || "默认规格",
    requestedSizeRaw: requestedSizeRaw || "自适应 1K~2K",
    refDimensions: refDims || "无参考图",
    mappedAspect,
    aspectDowngradedNote,
    qualityRequested: "auto",
    qualityApplied: "auto",
    qualityDowngradedNote: "",
    outputDimensions: outDims,
    variants: results.length,
  };

  log("INFO", `Gemini 网页版出图成功 (x${results.length})`, {
    mappedAspect,
    outputs: results.map((i) => ({ file: basename(i.filePath), size: `${i.width}x${i.height}` })),
  });

  // 仅当前处于 Gemini 网页版模式时，出图后顺手同步一次官方 /usage 百分比（用完立刻关闭临时 /usage 页）
  if (config.engineMode === "gemini_web_only") {
    refreshGeminiUsage(false).catch(() => {});
  }
  return results;
}

/**
 * 通用智能并发调度器（纯手动二选一：Google Flow / Gemini 网页版）：
 * - Google Flow：默认主力渠道，支持 4 并发合并、满载提前发车、并行 2K 下载与逐张流式秒回，绝不触碰 Gemini 页面
 * - Gemini 网页版：仅在用户手动切换并按下生图时，复用同一登录态自动调出 Gemini 网页生图（自动压至 1 并发）
 */
function generateViaFlow({
  prompt,
  refEntries = [],
  aspectRatio,
  downloadQuality,
  thinkingLevel = "",
  requestedModel = "",
  requestedAspectRaw = "",
  requestedSizeRaw = "",
  variants = 1,
}) {
  config = loadConfig();
  const cleanPrompt = sanitizeFlowPrompt(prompt);
  if (!cleanPrompt) return Promise.reject(new BridgeHttpError(400, "Prompt 不能为空。"));

  let reqCount = Math.max(1, Number(variants || 1));
  if (reqCount > MAX_FLOW_CONCURRENCY) {
    concurrencyStats.clampedCount += reqCount - MAX_FLOW_CONCURRENCY;
    concurrencyStats.lastClampNote = `单次请求要求 ${reqCount} 张，已自动压成 ${MAX_FLOW_CONCURRENCY} 张`;
    log("WARN", concurrencyStats.lastClampNote);
    reqCount = MAX_FLOW_CONCURRENCY;
  }

  const refSlice = refEntries.slice(0, 3);
  const refFiles = refSlice.map((r) => r.filePath);
  const refMeta = refSlice.map((r) => ({ width: r.width, height: r.height }));

  // 若面板切换为「仅用 Gemini 网页版」，强制单并发（上限 1），超出并发全部压为 1
  if (config.engineMode === "gemini_web_only") {
    const enforce = config.enforceMaxConcurrency !== false;
    const inFlight = getGeminiWebInFlightCount();
    if (enforce && inFlight >= 1) {
      concurrencyStats.clampedCount += reqCount;
      concurrencyStats.lastClampNote = "Gemini 网页版仅支持 1 并发（当前已有 1 张生成中），超出请求已自动压限";
      log("WARN", concurrencyStats.lastClampNote);
      return Promise.reject(
        new BridgeHttpError(
          429,
          "Gemini 网页版仅支持 1 并发，当前已有 1 张正在生成，已自动拦截多余并发。请等当前图片完成后再发。",
          "gemini_concurrency_clamped",
        ),
      );
    }
    return executeGeminiWebBatch({
      prompt: cleanPrompt,
      refFiles,
      refMeta,
      aspectRatio,
      clientModel: requestedModel,
      requestedAspectRaw,
      requestedSizeRaw,
      variants: reqCount,
    });
  }

  const flowModel = resolveFlowModel(requestedModel, config.defaultModel);
  const refHashes = refSlice.map((r) => r.hash || basename(r.filePath));
  const resolvedQuality = downloadQuality || config.defaultDownloadQuality || "upscaled";
  const resolvedThinking = resolveThinkingLevel(thinkingLevel, config.thinkingLevel || "High");
  const batchKey = createHash("sha256")
    .update(JSON.stringify({ cleanPrompt, refHashes, aspectRatio: aspectRatio || "", resolvedQuality, resolvedThinking, flowModel }))
    .digest("hex")
    .slice(0, 16);

  const enforce = config.enforceMaxConcurrency !== false;

  // 情况 1：已存在同图+同提示词+同模型的聚合窗口 -> 合并进同一个 x2/x3/x4 批次
  const existing = pendingBatches.get(batchKey);
  if (existing) {
    const remainingInBatch = MAX_FLOW_CONCURRENCY - existing.totalImages;
    if (remainingInBatch <= 0) {
      if (enforce) {
        concurrencyStats.clampedCount += reqCount;
        concurrencyStats.lastClampNote = `检测到同图并发 ≥ 5 张，已自动压至最多 ${MAX_FLOW_CONCURRENCY} 张（超出请求已拦截）`;
        log("WARN", concurrencyStats.lastClampNote, { batchKey });
        return Promise.reject(
          new BridgeHttpError(
            429,
            `受 Google Flow 限制最多并发 ${MAX_FLOW_CONCURRENCY} 张：本次同图并发已自动合并并压至 ${MAX_FLOW_CONCURRENCY} 张生成，超出的第 ${existing.totalImages + 1} 张已自动拦截。`,
            "flow_concurrency_clamped",
          ),
        );
      }
    } else {
      const granted = Math.min(reqCount, remainingInBatch);
      if (granted < reqCount) {
        concurrencyStats.clampedCount += reqCount - granted;
        concurrencyStats.lastClampNote = `同批合并后超出 4 张上限，已自动压成 ${MAX_FLOW_CONCURRENCY} 张`;
        log("WARN", concurrencyStats.lastClampNote, { batchKey });
      }
      return new Promise((resolve, reject) => {
        existing.slots.push({ count: granted, resolve, reject });
        existing.totalImages += granted;
        log("INFO", `同图并发已自动合并为 x${existing.totalImages} 并行生成`, { batchKey, flowModel, slots: existing.slots.length });
        // 已攒满 4 张并发上限时立刻取消剩余等待定时器、0ms 提前发车！
        if (existing.totalImages >= MAX_FLOW_CONCURRENCY && typeof existing.launch === "function") {
          existing.launch("full");
        }
      });
    }
  }

  // 情况 2：跨批次全局活跃并发数检测（例如一次同时发来 5 张及以上不同照片）
  const currentInFlight = getInFlightImageCount();
  if (enforce && currentInFlight >= MAX_FLOW_CONCURRENCY) {
    concurrencyStats.clampedCount += reqCount;
    concurrencyStats.lastClampNote = `检测到全局并发达 ${currentInFlight + reqCount} 张（超过 4 张上限），已自动压至 ${MAX_FLOW_CONCURRENCY} 张并拦截超出请求`;
    log("WARN", concurrencyStats.lastClampNote);
    return Promise.reject(
      new BridgeHttpError(
        429,
        `受 Google Flow 限制当前最多并发 ${MAX_FLOW_CONCURRENCY} 张（已有 ${currentInFlight} 张正在生成），超出的请求已自动拦截压限。请等待当前批次完成后再发。`,
        "flow_concurrency_clamped",
      ),
    );
  }

  const allowedFirst = enforce ? Math.min(reqCount, Math.max(1, MAX_FLOW_CONCURRENCY - currentInFlight)) : reqCount;
  if (allowedFirst < reqCount) {
    concurrencyStats.clampedCount += reqCount - allowedFirst;
    concurrencyStats.lastClampNote = `剩余并发槽位不足，已自动将本次请求压成 ${allowedFirst} 张`;
    log("WARN", concurrencyStats.lastClampNote);
  }

  return new Promise((resolve, reject) => {
    const batch = {
      key: batchKey,
      prompt: cleanPrompt,
      refFiles,
      refMeta,
      aspectRatio,
      downloadQuality: resolvedQuality,
      thinkingLevel: resolvedThinking,
      flowModel,
      clientModel: requestedModel,
      requestedAspectRaw,
      requestedSizeRaw,
      slots: [{ count: allowedFirst, resolve, reject }],
      totalImages: allowedFirst,
      timer: null,
      launched: false,
      launch: null,
    };
    pendingBatches.set(batchKey, batch);

    const launchBatch = async (reason = "window") => {
      if (batch.launched) return;
      batch.launched = true;
      if (batch.timer) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      pendingBatches.delete(batchKey);
      if (reason === "full") {
        log("INFO", `并发已凑满 x${batch.totalImages}，提前 0ms 发车`, { batchKey, flowModel, slots: batch.slots.length });
      }
      if (batch.slots.length > 1) {
        concurrencyStats.mergedBatches += 1;
      }
      // 逐张流式派发器：Flow 每下载落盘 1 张就立刻 resolve 对应的等待中 HTTP slot，修图软件立刻弹出该张成品图
      let slotCursor = 0;
      const slotBuffer = [];
      let streamedCount = 0;
      const dispatchReadyImage = (img) => {
        streamedCount += 1;
        slotBuffer.push(img);
        while (slotCursor < batch.slots.length) {
          const slot = batch.slots[slotCursor];
          if (slot.resolved) {
            slotCursor++;
            continue;
          }
          if (slotBuffer.length < slot.count) break;
          const slice = slotBuffer.splice(0, slot.count);
          slot.resolved = true;
          slot.resolve(slice);
          slotCursor++;
        }
      };

      try {
        const imgs = await executeFlowBatch({
          prompt: batch.prompt,
          refFiles: batch.refFiles,
          refMeta: batch.refMeta,
          aspectRatio: batch.aspectRatio,
          downloadQuality: batch.downloadQuality,
          thinkingLevel: batch.thinkingLevel,
          flowModel: batch.flowModel,
          clientModel: batch.clientModel,
          requestedAspectRaw: batch.requestedAspectRaw,
          requestedSizeRaw: batch.requestedSizeRaw,
          variants: batch.totalImages,
          onImageReady: dispatchReadyImage,
        });
        // 收尾：若还有尚未 resolve 的 slot（例如单请求要求多张但实际只成功出部分图，或部分并发卡片失败）
        for (const slot of batch.slots) {
          if (slot.resolved) continue;
          if (slotBuffer.length > 0) {
            const slice = slotBuffer.splice(0, slot.count);
            slot.resolved = true;
            slot.resolve(slice);
          } else if (imgs && imgs.length > 0 && batch.slots.length === 1) {
            slot.resolved = true;
            slot.resolve(imgs);
          } else {
            slot.resolved = true;
            slot.reject(new Error(`Flow 本批次仅成功产出 ${imgs?.length || 0}/${batch.totalImages} 张，当前槽位未分到成品图。`));
          }
        }
      } catch (err) {
        for (const slot of batch.slots) {
          if (!slot.resolved) {
            slot.resolved = true;
            slot.reject(err);
          }
        }
      }
    };
    batch.launch = launchBatch;

    if (batch.totalImages >= MAX_FLOW_CONCURRENCY) {
      // 单请求已直接满载 4 张，无需白等合并窗口，直接发车
      queueMicrotask(() => void launchBatch("full"));
    } else {
      const windowMs = Math.max(200, Math.min(5000, Number(config.coalesceWindowMs ?? 1400)));
      batch.timer = setTimeout(() => void launchBatch("window"), windowMs);
    }
  });
}

// ---------- Gemini & OpenAI 协议处理 ----------

async function handleGeminiGenerate(req, res, pathname, bodyObj, isStream) {
  const modelMatch = pathname.match(/\/models\/(?:models\/)?([^/:]+)/);
  const modelName = modelMatch ? decodeURIComponent(modelMatch[1]) : "nano-banana-3";
  const textParts = [];
  const rawImages = [];

  if (bodyObj?.systemInstruction?.parts) {
    for (const p of bodyObj.systemInstruction.parts) {
      if (typeof p?.text === "string" && p.text.trim()) textParts.push(p.text.trim());
    }
  }
  for (const content of bodyObj?.contents || []) {
    for (const p of Array.isArray(content?.parts) ? content.parts : []) {
      if (typeof p?.text === "string" && p.text.trim()) textParts.push(p.text.trim());
      const inline = p?.inlineData || p?.inline_data;
      if (inline?.data) rawImages.push({ data: inline.data, mime: inline.mimeType || inline.mime_type });
      const fileData = p?.fileData || p?.file_data;
      if (fileData?.fileUri && /^https?:\/\//i.test(fileData.fileUri)) {
        rawImages.push({ data: fileData.fileUri, mime: fileData.mimeType || fileData.mime_type });
      }
    }
  }

  const savedRefs = [];
  for (const img of rawImages.slice(0, 3)) savedRefs.push(await saveRefImageFromData(img.data, img.mime));

  const genCfg = bodyObj?.generationConfig || bodyObj?.generation_config || {};
  const imgCfg = genCfg?.imageConfig || genCfg?.image_config || {};
  const thinkCfg = genCfg?.thinkingConfig || genCfg?.thinking_config || {};
  const requestedThinking = thinkCfg?.thinkingLevel || thinkCfg?.thinking_level || "";
  const requestedAspect = imgCfg?.aspectRatio || imgCfg?.aspect_ratio || genCfg?.aspectRatio;
  const requestedSize = imgCfg?.imageSize || imgCfg?.image_size || imgCfg?.resolution;
  const aspectRatio = parseAspectRatio(requestedAspect, savedRefs[0]?.width, savedRefs[0]?.height);
  const downloadQuality = resolveDownloadQuality(requestedSize);
  const prompt = textParts.join("\n").trim() || "Enhance and refine the reference image naturally.";

  const images = await generateViaFlow({
    prompt,
    refEntries: savedRefs,
    aspectRatio,
    downloadQuality,
    thinkingLevel: requestedThinking,
    requestedModel: modelName,
    requestedAspectRaw: requestedAspect ? String(requestedAspect) : "",
    requestedSizeRaw: requestedSize ? String(requestedSize) : "",
    variants: Number(genCfg?.candidateCount || 1),
  });

  const payload = {
    candidates: images.map((img, idx) => ({
      content: {
        role: "model",
        parts: [{ inlineData: { mimeType: img.mimeType, data: img.base64 } }],
      },
      finishReason: "STOP",
      index: idx,
    })),
    usageMetadata: {
      promptTokenCount: Math.max(10, Math.ceil(prompt.length / 2)),
      candidatesTokenCount: 1680 * images.length,
      totalTokenCount: Math.max(10, Math.ceil(prompt.length / 2)) + 1680 * images.length,
    },
    modelVersion: modelName,
  };

  if (isStream) {
    const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (reqUrl.searchParams.get("alt") === "sse") {
      setCors(res);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }
    return sendJson(res, 200, [payload]);
  }
  sendJson(res, 200, payload);
}

async function handleOpenAiImagesGenerate(req, res, bodyObj) {
  const prompt = String(bodyObj?.prompt || "").trim();
  const n = Math.max(1, Number(bodyObj?.n || 1));
  const responseFormat = String(bodyObj?.response_format || "b64_json").toLowerCase();
  const savedRefs = [];
  for (const item of [].concat(bodyObj?.image || [], bodyObj?.images || [], bodyObj?.reference_images || []).slice(0, 3)) {
    if (typeof item === "string" && item.trim()) savedRefs.push(await saveRefImageFromData(item.trim()));
  }
  const requestedAspectRaw = String(bodyObj?.aspect_ratio || bodyObj?.size || "").trim();
  const requestedSizeRaw = String(bodyObj?.image_size || bodyObj?.quality || "").trim();
  const aspectRatio = parseAspectRatio(requestedAspectRaw, savedRefs[0]?.width, savedRefs[0]?.height);
  const downloadQuality = resolveDownloadQuality(bodyObj?.image_size || bodyObj?.quality);
  const images = await generateViaFlow({
    prompt,
    refEntries: savedRefs,
    aspectRatio,
    downloadQuality,
    requestedModel: String(bodyObj?.model || ""),
    requestedAspectRaw,
    requestedSizeRaw,
    variants: n,
  });
  const baseUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;
  const data = images.map((img) =>
    responseFormat === "url"
      ? { url: `${baseUrl}/files/${img.serveName}`, revised_prompt: prompt }
      : { b64_json: img.base64, url: `${baseUrl}/files/${img.serveName}`, revised_prompt: prompt },
  );
  sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
}

async function handleOpenAiImagesEdit(req, res, rawBuf, contentType) {
  if (!/multipart\/form-data/i.test(contentType)) {
    return handleOpenAiImagesGenerate(req, res, JSON.parse(rawBuf.toString("utf8") || "{}"));
  }
  const { fields, files } = parseMultipart(rawBuf, contentType);
  const savedRefs = [];
  for (const f of files) {
    if (f.field === "mask" || savedRefs.length >= 3) continue;
    savedRefs.push(await saveRefImageBuffer(f.data, f.contentType, "edit"));
  }
  const requestedAspectRaw = String(fields.size || fields.aspect_ratio || "").trim();
  const requestedSizeRaw = String(fields.quality || fields.image_size || "").trim();
  const images = await generateViaFlow({
    prompt: String(fields.prompt || "").trim() || "Edit and refine the image naturally.",
    refEntries: savedRefs,
    aspectRatio: parseAspectRatio(requestedAspectRaw, savedRefs[0]?.width, savedRefs[0]?.height),
    downloadQuality: resolveDownloadQuality(fields.quality || fields.image_size),
    requestedModel: String(fields.model || ""),
    requestedAspectRaw,
    requestedSizeRaw,
    variants: Math.max(1, Number(fields.n || 1)),
  });
  const baseUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;
  const responseFormat = String(fields.response_format || "b64_json").toLowerCase();
  const data = images.map((img) =>
    responseFormat === "url"
      ? { url: `${baseUrl}/files/${img.serveName}` }
      : { b64_json: img.base64, url: `${baseUrl}/files/${img.serveName}` },
  );
  sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
}

async function handleOpenAiChatCompletions(req, res, bodyObj) {
  const model = String(bodyObj?.model || "gemini-nano-banana-3");
  const isStream = Boolean(bodyObj?.stream);
  const textParts = [];
  const rawImages = [];
  for (const msg of bodyObj?.messages || []) {
    if (typeof msg?.content === "string" && msg.content.trim()) textParts.push(msg.content.trim());
    else if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) textParts.push(part.text.trim());
        else if (part?.type === "image_url") {
          const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          if (u) rawImages.push(u);
        } else if (part?.type === "input_image" && part.image_url) rawImages.push(part.image_url);
      }
    }
  }
  const savedRefs = [];
  for (const u of rawImages.slice(0, 3)) savedRefs.push(await saveRefImageFromData(u));
  const requestedAspectRaw = String(bodyObj?.aspect_ratio || bodyObj?.size || bodyObj?.extra_body?.aspect_ratio || "").trim();
  const requestedSizeRaw = String(bodyObj?.image_size || bodyObj?.quality || "").trim();
  const images = await generateViaFlow({
    prompt: textParts.join("\n").trim() || "Refine the reference image naturally.",
    refEntries: savedRefs,
    aspectRatio: parseAspectRatio(requestedAspectRaw, savedRefs[0]?.width, savedRefs[0]?.height),
    downloadQuality: resolveDownloadQuality(bodyObj?.image_size || bodyObj?.quality),
    requestedModel: model,
    requestedAspectRaw,
    requestedSizeRaw,
    variants: Math.max(1, Number(bodyObj?.n || 1)),
  });
  const img = images[0];
  const content = `![image](data:${img.mimeType};base64,${img.base64})`;
  const id = `chatcmpl-${randomUUID().slice(0, 12)}`;
  const created = Math.floor(Date.now() / 1000);
  if (isStream) {
    setCors(res);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  sendJson(res, 200, {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 50, completion_tokens: 1680, total_tokens: 1730 },
  });
}

// ---------- HTTP 主服务 ----------

const server = createServer(async (req, res) => {
  const reqId = randomBytes(3).toString("hex");
  const cleanPath = sanitizeUrl(req.url);
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (!pathname.startsWith("/api/panel/state") && pathname !== "/favicon.ico") {
    log("REQ", `[${reqId}] ${req.method} ${cleanPath}`);
  }

  try {
    // 0. 图标（防浏览器回退到灰地球）
    if (req.method === "GET" && pathname === "/favicon.ico") {
      if (existsSync(FAVICON_ICO_PATH)) {
        const ico = readFileSync(FAVICON_ICO_PATH);
        setCors(res);
        res.writeHead(200, { "Content-Type": "image/x-icon", "Content-Length": ico.length });
        res.end(ico);
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. 中文控制面板 UI
    if (req.method === "GET" && (pathname === "/" || pathname === "/ui")) {
      setCors(res);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(PANEL_HTML_PATH, "utf8"));
      return;
    }

    // 2. 健康检查
    if (req.method === "GET" && (pathname === "/health" || pathname === "/v1/health")) {
      return sendJson(res, 200, {
        ok: true,
        service: "flow-bridge",
        version: APP_VERSION,
        flowMcpAlive: await isFlowMcpAlive(),
        flowProject: config.flowProjectName,
        defaultModel: config.defaultModel,
        defaultDownloadQuality: config.defaultDownloadQuality,
        accountTier: accountState.tier,
        maxConcurrency: MAX_FLOW_CONCURRENCY,
        inFlightImages: getInFlightImageCount(),
      });
    }

    // 3. 控制面板管理 API
    if (req.method === "GET" && pathname === "/api/panel/state") {
      config = loadConfig();
      const forceProbe = url.searchParams.get("probe") === "1";
      const [flowMcpAlive, flow] = await Promise.all([isFlowMcpAlive(), probeFlowQuick(forceProbe), syncLiveFlowProgress()]);
      const running = [...runningBatches.values()];
      const earliest = running.length ? Math.min(...running.map((b) => b.startedAt)) : null;
      return sendJson(res, 200, {
        version: APP_VERSION,
        config,
        flowMcpAlive,
        flow,
        localAuth: inspectLocalLoginProfile(flow),
        account: accountState,
        usage: getTodayUsageSummary(accountState, config.customDailyLimit, config.defaultModel),
        geminiUsage: geminiUsageState,
        storage: getOutputStorageStats(config),
        tierSpecs: TIER_SPECS,
        availableModels: FLOW_IMAGE_MODELS,
        lastSizeTrace,
        liveProgress: buildLiveProgressSnapshot(),
        browsers: detectBrowsers(config.customBrowserPath),
        activeBrowser: resolveBestBrowser(config.customBrowserPath),
        autostart: getAutostartStatus(),
        outputRoot: getEffectiveOutputDir(config),
        dataDir: DATA_DIR,
        appRoot: APP_ROOT,
        activePorts: { port: PORT, flowMcpPort: FLOW_PORT, cdpPort: CDP_PORT },
        portsPendingRestart: config.port !== PORT || config.flowMcpPort !== FLOW_PORT || config.cdpPort !== CDP_PORT,
        concurrency: {
          maxConcurrency: MAX_FLOW_CONCURRENCY,
          activeImages: getInFlightImageCount(),
          runningBatches: running.length,
          pendingBatches: pendingBatches.size,
          mergedBatches: concurrencyStats.mergedBatches,
          clampedCount: concurrencyStats.clampedCount,
          lastClampNote: concurrencyStats.lastClampNote,
          elapsedSec: earliest ? Math.round((Date.now() - earliest) / 1000) : 0,
        },
        recentLogs: recentLogs.slice(-30),
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/detect-account") {
      const detected = await refreshAccountTier(true);
      return sendJson(res, 200, {
        ok: true,
        account: detected,
        usage: getTodayUsageSummary(detected, config.customDailyLimit, config.defaultModel),
        config,
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/reset-usage") {
      resetTodayUsage();
      log("INFO", "已手动清零 Flow 今日额度计数");
      return sendJson(res, 200, {
        ok: true,
        usage: getTodayUsageSummary(accountState, config.customDailyLimit, config.defaultModel),
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/reset-gemini-usage") {
      resetGeminiTodayUsage();
      log("INFO", "已手动清零 Gemini 网页版今日计数");
      return sendJson(res, 200, {
        ok: true,
        usage: getTodayUsageSummary(accountState, config.customDailyLimit, config.defaultModel),
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/config") {
      const patch = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      if (patch.maxOutputStorageGb !== undefined) {
        const val = Number(patch.maxOutputStorageGb);
        if (!Number.isFinite(val) || val < 1) {
          return sendJson(res, 400, { error: "出图目录保留上限不能小于 1 GB，请输入不小于 1 的数值。" });
        }
      }
      if (patch.defaultDownloadQuality) {
        const qCheck = enforceTierQuality(patch.defaultDownloadQuality, accountState.tier);
        if (qCheck.downgraded) {
          patch.defaultDownloadQuality = qCheck.quality;
          log("WARN", qCheck.reason);
        }
      }
      const prevTheme = config.theme;
      config = saveConfig(patch);
      if (config.theme !== prevTheme) {
        process.stdout.write(`@@FLOWBRIDGE_THEME:${config.theme}@@\n`);
      }
      // 保存容量上限或出图目录后，立即检查一次空间上限
      const cleanRes = enforceOutputStorageLimit(config);
      if (cleanRes.cleanedCount > 0) {
        log("INFO", `已按新上限 (${config.maxOutputStorageGb} GB) 自动清理 ${cleanRes.cleanedCount} 张旧图，释放 ${cleanRes.freedMb} MB`);
      }
      log("INFO", "已保存设置", {
        engineMode: config.engineMode,
        model: config.defaultModel,
        thinkingLevel: config.thinkingLevel,
        quality: config.defaultDownloadQuality,
        uploadTimeoutSeconds: config.uploadTimeoutSeconds,
        waitTimeoutSeconds: config.waitTimeoutSeconds,
        lowQuotaAlertPercent: config.lowQuotaAlertPercent,
        optimizeLargeRefImages: config.optimizeLargeRefImages,
        maxOutputStorageGb: config.maxOutputStorageGb,
        theme: config.theme,
      });
      return sendJson(res, 200, {
        ok: true,
        config,
        storage: cleanRes.stats,
        cleanedCount: cleanRes.cleanedCount,
        portsPendingRestart: config.port !== PORT || config.flowMcpPort !== FLOW_PORT || config.cdpPort !== CDP_PORT,
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/engine") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      config = saveConfig({ engineMode: body.engineMode });
      const labels = {
        flow_only: "Google Flow（主力 4 并发）",
        gemini_web_only: "Gemini 网页版（手动兜底 · 生图时自动调出网页）",
      };
      // 切回 Google Flow 时，自动清理独立浏览器中多余的 Gemini 标签页，确保只保留 Flow 单页
      if (config.engineMode === "flow_only") {
        closeGeminiTabsViaCdp(CDP_PORT)
          .then((r) => {
            if (r?.closed > 0) log("INFO", `已切回 Google Flow，顺手关闭 ${r.closed} 个多余 Gemini 标签页（仅保留 Flow 页面）`);
          })
          .catch(() => {});
      }
      log("INFO", `已手动切换出图引擎：${labels[config.engineMode] || config.engineMode}`);
      return sendJson(res, 200, { ok: true, engineMode: config.engineMode });
    }

    if (req.method === "POST" && pathname === "/api/panel/thinking") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      const nextLevel = resolveThinkingLevel(body.thinkingLevel, config.thinkingLevel || "High");
      config = saveConfig({ thinkingLevel: nextLevel });
      const zh = nextLevel === "Low" ? "低 (Low)" : nextLevel === "Medium" ? "中 (Medium)" : "高 (High)";
      log("INFO", `已切换 Flow 思考深度：${zh}`);
      return sendJson(res, 200, { ok: true, thinkingLevel: config.thinkingLevel });
    }

    if (req.method === "POST" && pathname === "/api/panel/detect-gemini-usage") {
      const detected = await refreshGeminiUsage(true);
      return sendJson(res, 200, { ok: true, geminiUsage: detected });
    }

    if (req.method === "POST" && pathname === "/api/panel/pick-output-dir") {
      const currentDir = getEffectiveOutputDir(config).replace(/'/g, "''");
      const psScript = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "Add-Type -AssemblyName System.Windows.Forms",
        "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }",
        "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$dlg.Description = '选择 FlowBridge 出图保存文件夹'",
        `$dlg.SelectedPath = '${currentDir}'`,
        "$dlg.ShowNewFolderButton = $true",
        "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }",
        "$owner.Dispose()",
      ].join("; ");
      const picked = await new Promise((ok) => {
        const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", psScript], { windowsHide: true });
        let out = "";
        child.stdout.on("data", (d) => (out += d.toString("utf8")));
        child.on("exit", () => ok(out.trim()));
        child.on("error", () => ok(""));
      });
      if (!picked) return sendJson(res, 200, { ok: true, cancelled: true });
      config = saveConfig({ outputDir: picked });
      const cleanRes = enforceOutputStorageLimit(config);
      log("INFO", `已切换出图目录至 ${cleanRes.stats.outputDir}`);
      return sendJson(res, 200, { ok: true, cancelled: false, outputDir: cleanRes.stats.outputDir, storage: cleanRes.stats });
    }

    if (req.method === "POST" && pathname === "/api/panel/enforce-storage") {
      const cleanRes = enforceOutputStorageLimit(config);
      if (cleanRes.cleanedCount > 0) {
        log("INFO", `手动触发空间清理：删除 ${cleanRes.cleanedCount} 张旧图，释放 ${cleanRes.freedMb} MB`);
      }
      return sendJson(res, 200, { ok: true, ...cleanRes });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-url") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      const target = String(body.url || "").trim();
      if (!/^https:\/\/github\.com\/17-xvii\/FlowBridge/i.test(target)) {
        return sendJson(res, 400, { error: "仅允许打开官方开源仓库链接" });
      }
      spawn("cmd.exe", ["/c", "start", "", target], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/panel/theme") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      config = saveConfig({ theme: body.theme });
      process.stdout.write(`@@FLOWBRIDGE_THEME:${config.theme}@@\n`);
      return sendJson(res, 200, { ok: true, theme: config.theme });
    }

    if (req.method === "POST" && pathname === "/api/panel/test-local") {
      const t0 = Date.now();
      const [mcpOk, cdpOk] = await Promise.all([isFlowMcpAlive(), isCdpAlive()]);
      return sendJson(res, 200, {
        ok: true,
        latencyMs: Date.now() - t0,
        gatewayUrl: `http://${HOST}:${PORT}/`,
        modelsCount: MODEL_CATALOG.length,
        primaryModels: FLOW_IMAGE_MODELS.map((m) => m.id),
        flowMcpAlive: mcpOk,
        cdpAlive: cdpOk,
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-data") {
      mkdirSync(DATA_DIR, { recursive: true });
      spawn("explorer.exe", [DATA_DIR], { detached: true, stdio: "ignore" }).unref();
      return sendJson(res, 200, { ok: true, path: DATA_DIR });
    }

    if (req.method === "POST" && pathname === "/api/panel/reset-config") {
      config = resetConfigToDefaults();
      process.stdout.write(`@@FLOWBRIDGE_THEME:${config.theme}@@\n`);
      log("INFO", "已恢复默认配置");
      return sendJson(res, 200, { ok: true, config });
    }

    if (req.method === "POST" && pathname === "/api/panel/restart-backend") {
      log("INFO", "收到重启后台服务指令，正在通知托盘宿主重启内核与网关...");
      sendJson(res, 200, { ok: true });
      process.stdout.write("@@FLOWBRIDGE_RESTART@@\n");
      return;
    }

    if (req.method === "POST" && pathname === "/api/panel/autostart") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      const autostart = setAutostart(Boolean(body.enabled));
      log("INFO", autostart.enabled ? "已开启开机自动静默启动" : "已关闭开机自动静默启动");
      return sendJson(res, 200, { ok: true, autostart });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-flow") {
      const result = await bringFlowBrowserToFront();
      lastFlowProbe.checkedAt = 0;
      log("INFO", "已唤起独立 Flow 浏览器", result);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-gemini") {
      const result = await openGeminiWebBrowser();
      lastFlowProbe.checkedAt = 0;
      log("INFO", "已按用户指令打开独立浏览器 Gemini 网页版", result);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === "POST" && pathname === "/api/panel/check-dialogs") {
      if (getInFlightImageCount() > 0 || runningBatches.size > 0) {
        return sendJson(res, 409, { error: "当前正在出图，请等待当前批次完成后再检查协议弹窗。" });
      }
      const resDialogs = await resolveFlowDialogsViaCdp(CDP_PORT);
      lastFlowProbe.checkedAt = 0;
      let broughtBrowserToFront = false;
      if (resDialogs.dismissed.length > 0) {
        log("INFO", `已自动点掉 ${resDialogs.dismissed.length} 个 Google Flow 协议/引导弹窗`, { dismissed: resDialogs.dismissed });
      }
      if (!resDialogs.clean && resDialogs.remaining.length > 0) {
        await bringFlowBrowserToFront().catch(() => {});
        broughtBrowserToFront = true;
        log("WARN", "检测到需人工确认的 Flow 协议弹窗，已自动置顶独立浏览器提醒用户点击", {
          remaining: resDialogs.remaining.map((d) => d.title),
        });
      } else if (resDialogs.signedIn && resDialogs.inProject && accountState.tier === "unknown") {
        refreshAccountTier(false).catch(() => {});
      }
      return sendJson(res, 200, {
        ...resDialogs,
        needsManualAction: !resDialogs.clean,
        broughtBrowserToFront,
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/new-project") {
      const result = await callFlowApi("new_project", { title: config.flowProjectName || "FlowBridgeNB3" });
      lastFlowProbe.checkedAt = 0;
      log("INFO", "已在 Flow 新建项目", { project: config.flowProjectName });
      return sendJson(res, 200, { ok: true, result });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-output") {
      const targetDir = getEffectiveOutputDir(config);
      spawn("explorer.exe", [targetDir], { detached: true, stdio: "ignore" }).unref();
      return sendJson(res, 200, { ok: true, path: targetDir });
    }

    if (req.method === "POST" && pathname === "/api/panel/clean-refs") {
      const removed = cleanupOldRefs(true);
      log("INFO", `清理临时参考图 ${removed} 个`);
      return sendJson(res, 200, { ok: true, removed });
    }

    if (req.method === "POST" && pathname === "/api/panel/hide") {
      sendJson(res, 200, { ok: true });
      process.stdout.write("@@FLOWBRIDGE_HIDE@@\n");
      return;
    }

    if (req.method === "POST" && pathname === "/api/panel/shutdown") {
      log("INFO", "收到彻底退出指令，通知托盘宿主释放全部端口与子进程...");
      sendJson(res, 200, { ok: true });
      process.stdout.write("@@FLOWBRIDGE_SHUTDOWN@@\n");
      setTimeout(() => process.exit(0), 600);
      return;
    }

    // 4. 图片托管
    if (req.method === "GET" && pathname.startsWith("/files/")) {
      const fullPath = SERVED_FILES.get(basename(pathname.slice("/files/".length)));
      if (!fullPath || !existsSync(fullPath)) return sendJson(res, 404, { error: "Image not found" });
      const buf = readFileSync(fullPath);
      const meta = inspectImageBuffer(buf);
      setCors(res);
      res.writeHead(200, { "Content-Type": meta.mime, "Content-Length": buf.length });
      res.end(buf);
      return;
    }

    // 5. 模型列表与余额探活（直接向客户端暴露 Google Flow 3 款 0 积分模型 + 兼容别名）
    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      const now = Math.floor(Date.now() / 1000);
      return sendJson(res, 200, {
        object: "list",
        data: MODEL_CATALOG.map((m) => ({
          id: m.id,
          object: "model",
          created: now,
          owned_by: "google-flow-local",
          description: m.displayName,
        })),
      });
    }
    if (req.method === "GET" && pathname === "/v1beta/models") {
      return sendJson(res, 200, {
        models: MODEL_CATALOG.map((m) => ({
          name: m.id,
          id: m.id,
          displayName: m.displayName,
          description: `Google Flow 本地直连模型 -> ${m.flowModel || config.defaultModel}`,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        })),
      });
    }
    if (req.method === "GET" && /^\/v1beta\/models\/(?:models\/)?[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split("/").pop());
      const found = MODEL_CATALOG.find((m) => m.id === id);
      return sendJson(res, 200, {
        name: id,
        id,
        displayName: found?.displayName || id,
        description: `Google Flow 本地直连模型 -> ${resolveFlowModel(id, config.defaultModel)}`,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      });
    }
    if (req.method === "GET" && (pathname === "/v1/dashboard/billing/subscription" || pathname === "/dashboard/billing/subscription")) {
      return sendJson(res, 200, { object: "billing_subscription", has_payment_method: true, hard_limit_usd: 999.0, system_hard_limit_usd: 999.0 });
    }
    if (req.method === "GET" && (pathname === "/v1/dashboard/billing/usage" || pathname === "/dashboard/billing/usage")) {
      const u = getTodayUsageSummary(accountState, config.customDailyLimit);
      return sendJson(res, 200, { object: "list", total_usage: Math.round(u.savedUsd * 100) });
    }
    if (req.method === "GET" && (pathname === "/v1/token/quota" || pathname === "/api/user/self")) {
      const u = getTodayUsageSummary(accountState, config.customDailyLimit);
      return sendJson(res, 200, {
        success: true,
        data: {
          quota: 500000000,
          used_quota: u.totalImages,
          unlimited_quota: true,
          account_tier: accountState.tier,
          today_images: u.totalImages,
        },
      });
    }

    // 6. Gemini 原生生图（兼容带或不带 models/ 前缀的路径）
    if (req.method === "POST" && /\/models\/(?:models\/)?[^/:]+:(generateContent|streamGenerateContent)$/.test(pathname)) {
      const bodyObj = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      return await handleGeminiGenerate(req, res, pathname, bodyObj, pathname.endsWith(":streamGenerateContent"));
    }

    // 7. OpenAI Images / Edits / Chat Completions
    if (req.method === "POST" && (pathname === "/v1/images/generations" || pathname === "/images/generations")) {
      const bodyObj = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      return await handleOpenAiImagesGenerate(req, res, bodyObj);
    }
    if (req.method === "POST" && (pathname === "/v1/images/edits" || pathname === "/images/edits")) {
      const rawBuf = await readBody(req);
      return await handleOpenAiImagesEdit(req, res, rawBuf, String(req.headers["content-type"] || ""));
    }
    if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
      const bodyObj = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      return await handleOpenAiChatCompletions(req, res, bodyObj);
    }

    const rawFallback = req.method === "POST" ? (await readBody(req, 512 * 1024)).toString("utf8").slice(0, 400) : "";
    log("WARN", `[${reqId}] 未匹配路径`, { method: req.method, path: cleanPath, bodyPreview: rawFallback });
    return sendJson(res, 404, { error: { message: `FlowBridge 未匹配该路径: ${req.method} ${pathname}`, type: "not_found" } });
  } catch (err) {
    const status = err instanceof BridgeHttpError ? err.statusCode : 500;
    const message = stripAnsi(err instanceof Error ? err.message : String(err));
    const type = err instanceof BridgeHttpError ? err.type : "flow_bridge_error";
    log(status === 429 ? "WARN" : "ERR", `[${reqId}] 处理失败 (${status})`, { path: cleanPath, error: message });
    return sendJson(res, status, { error: { code: status, message, status: status === 429 ? "RESOURCE_EXHAUSTED" : "INTERNAL", type } });
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 900_000;

server.listen(PORT, HOST, () => {
  log("INFO", `FlowBridge v${APP_VERSION} 网关已启动`, {
    panel: `http://${HOST}:${PORT}/`,
    flowMcp: FLOW_BASE,
    model: config.defaultModel,
    quality: config.defaultDownloadQuality,
    tier: accountState.tier,
    maxConcurrency: MAX_FLOW_CONCURRENCY,
  });
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
