#!/usr/bin/env node
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
  FLOW_HOME,
  FLOW_MCP_DIR,
  LOG_PATH,
  OUTPUT_ROOT,
  loadConfig,
  saveConfig,
} from "./config-store.mjs";
import { detectBrowsers, resolveBestBrowser } from "./browser-detect.mjs";
import { getAutostartStatus, setAutostart } from "./autostart.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PANEL_HTML_PATH = join(__dirname, "panel.html");
const TOKEN_FILE = join(FLOW_HOME, "token");
const REF_DIR = join(FLOW_HOME, "bridge-refs");
const SERVED_FILES = new Map();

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

const EXPOSED_MODELS = [
  "gemini-nano-banana-3",
  "nano-banana-3",
  "nano-banana-pro",
  "nano-banana-2",
  "gemini-3-pro-image-preview",
  "gemini-3.1-flash-image-preview",
  "gemini-2.5-flash-image",
  "gemini-2.5-flash-image-preview",
  "gemini-2.0-flash-exp-image-generation",
  "gpt-image-1",
  "dall-e-3",
];

let recentLogs = [];
let activeRequest = null; // { id, startedAt, promptPreview }
let lastFlowProbe = { checkedAt: 0, flow: {} };

function log(level, msg, extra) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : "";
  const line = `[${ts}] [${level}] ${msg}${suffix}`;
  recentLogs.push(line);
  if (recentLogs.length > 60) recentLogs = recentLogs.slice(-60);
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
        fail(new Error("Request body too large (>100MB)"));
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
  if (s === "2K" || s === "4K" || s === "8K" || s === "HD" || s === "HIGH" || s === "UPSCALED") return "upscaled";
  return config.defaultDownloadQuality === "original" ? "original" : "upscaled";
}

function sanitizeFlowPrompt(raw) {
  // 完整保留半角 @ 等全部提示词字符，仅将多行换行合并为单行空格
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
  const meta = inspectImageBuffer(buf);
  const ext =
    meta.ext ||
    (mimeHint?.includes("jpeg") || mimeHint?.includes("jpg")
      ? ".jpg"
      : mimeHint?.includes("webp")
        ? ".webp"
        : ".png");
  const filePath = join(REF_DIR, `ref-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`);
  writeFileSync(filePath, buf);
  return { filePath, ...meta };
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
    return data?.name === "flow-mcp";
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
      const page = list.find((t) => t.type === "page" && /flow\.google\.com|labs\.google/i.test(t.url)) || list.find((t) => t.type === "page");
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
      // 回退到 login.js
    }
  }
  const browser = resolveBestBrowser(config.customBrowserPath);
  if (!browser) throw new Error("未在电脑上检测到 Chrome、Edge 或 Brave 浏览器。");
  const loginScript = join(FLOW_MCP_DIR, "dist", "login.js");
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, [loginScript], {
      windowsHide: true,
      env: {
        ...process.env,
        FLOW_MCP_CHROME: browser.path,
        FLOW_MCP_CDP_PORT: String(CDP_PORT),
      },
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("exit", (code) => (code === 0 ? ok() : fail(new Error(stderr.trim() || `login.js exit ${code}`))));
    child.on("error", fail);
  });
  return { mode: "launched", browser: browser.name };
}

async function probeFlowQuick(force = false) {
  if (!force && Date.now() - lastFlowProbe.checkedAt < 8000) {
    return lastFlowProbe.flow;
  }
  if (!(await isFlowMcpAlive())) {
    lastFlowProbe = { checkedAt: Date.now(), flow: {} };
    return {};
  }
  // 轻量读取 CDP 目标 URL（绝不干扰正在跑图的 Playwright 操作）
  if (!(await isCdpAlive())) {
    lastFlowProbe = { checkedAt: Date.now(), flow: { signedIn: false, inProject: false, url: "" } };
    return lastFlowProbe.flow;
  }
  try {
    const list = await (await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    const page = list.find((t) => t.type === "page" && /flow\.google\.com|labs\.google/i.test(t.url));
    const url = page?.url || "";
    const isAbout = /\/about\b/i.test(url) || /accounts\.google\.com/i.test(url);
    const inProject = /\/project\//i.test(url);
    const signedIn = Boolean(page) && !isAbout;
    lastFlowProbe = { checkedAt: Date.now(), flow: { signedIn, inProject, url } };
    return lastFlowProbe.flow;
  } catch (err) {
    lastFlowProbe = { checkedAt: Date.now(), flow: { error: err instanceof Error ? err.message : String(err) } };
    return lastFlowProbe.flow;
  }
}

async function ensureFlowSignedInAndProject() {
  const st = await callFlowApi("status", { detailed: false });
  const flow = st?.flow || {};
  const url = String(flow.url || "");
  if (!flow.signedIn || /\/about\b/i.test(url) || /accounts\.google\.com/i.test(url)) {
    throw new Error(
      "独立 Flow 浏览器尚未登录：请点托盘图标打开控制面板，点击「打开 Flow 浏览器 / 去登录」完成一次 Google 登录并进入项目。",
    );
  }
  if (!flow.inProject) {
    log("INFO", "Flow 已登录但未进项目，自动创建项目...", { project: config.flowProjectName });
    await callFlowApi("new_project", { title: config.flowProjectName || "FlowBridgeNB3" });
  }
}

async function generateViaFlow({ prompt, refFiles = [], aspectRatio, downloadQuality, variants = 1 }) {
  cleanupOldRefs(false);
  await ensureFlowSignedInAndProject();

  const cleanPrompt = sanitizeFlowPrompt(prompt);
  if (!cleanPrompt) throw new Error("Prompt 不能为空。");

  const refs = refFiles.slice(0, 3);
  if (refFiles.length > 3) {
    log("WARN", `收到 ${refFiles.length} 张参考图，flow-mcp 最多支持 3 张，已保留前 3 张`);
  }

  const scene = {
    type: "image",
    prompt: cleanPrompt,
    max_credits: 0,
    retries: 1,
    download_quality: downloadQuality || config.defaultDownloadQuality || "upscaled",
  };
  if (aspectRatio) scene.aspect_ratio = aspectRatio;
  if (refs.length > 0) scene.reference_images = refs;
  if (variants > 1) scene.variants = Math.min(4, Math.max(1, variants));

  const reqTag = randomBytes(3).toString("hex");
  const startMs = Date.now();
  activeRequest = { id: reqTag, startedAt: startMs, promptPreview: cleanPrompt.slice(0, 60) };

  log("INFO", "提交 Flow NB3 任务", {
    aspect_ratio: scene.aspect_ratio || "auto",
    download_quality: scene.download_quality,
    refCount: refs.length,
    promptLen: cleanPrompt.length,
  });

  try {
    const queued = await callFlowApi("generate", {
      project: config.flowProjectName || "FlowBridgeNB3",
      scenes: [scene],
    });
    const jobId = queued?.jobs?.[0]?.id;
    if (!jobId) throw new Error(`flow-mcp 未返回有效 job id: ${JSON.stringify(queued)}`);

    const maxMs = Math.max(60, Number(config.waitTimeoutSeconds ?? 300)) * 1000;
    while (Date.now() - startMs < maxMs) {
      const res = await callFlowApi("wait", { job_ids: [jobId], timeout_seconds: 30 });
      const job = res?.jobs?.[0];
      if (!job) throw new Error(`任务 ${jobId} 丢失`);
      if (job.status === "done") {
        const files = (job.files || []).filter((f) => existsSync(f));
        if (!files.length) throw new Error(`任务 ${jobId} 完成但未找到落盘图片`);
        const images = files.map((filePath) => {
          const buf = readFileSync(filePath);
          const meta = inspectImageBuffer(buf);
          const serveName = `${Date.now()}-${randomBytes(4).toString("hex")}${meta.ext}`;
          SERVED_FILES.set(serveName, filePath);
          return {
            filePath,
            serveName,
            mimeType: meta.mime,
            width: meta.width,
            height: meta.height,
            base64: buf.toString("base64"),
          };
        });
        log("INFO", "Flow NB3 出图成功", {
          elapsedSec: Math.round((Date.now() - startMs) / 1000),
          outputs: images.map((i) => ({ file: basename(i.filePath), size: `${i.width}x${i.height}` })),
        });
        return images;
      }
      if (job.status === "failed" || job.status === "cancelled") {
        throw new Error(job.error || `Flow 任务失败（status=${job.status}）`);
      }
    }
    throw new Error(`等待 Flow 出图超时（超过 ${Math.round(maxMs / 1000)} 秒）`);
  } finally {
    if (activeRequest?.id === reqTag) activeRequest = null;
  }
}

// ---------- Gemini & OpenAI 协议处理 ----------

async function handleGeminiGenerate(req, res, pathname, bodyObj, isStream) {
  const modelMatch = pathname.match(/\/models\/([^/:]+)/);
  const modelName = modelMatch ? decodeURIComponent(modelMatch[1]) : "gemini-nano-banana-3";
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
  const requestedAspect = imgCfg?.aspectRatio || imgCfg?.aspect_ratio || genCfg?.aspectRatio;
  const requestedSize = imgCfg?.imageSize || imgCfg?.image_size || imgCfg?.resolution;
  const aspectRatio = parseAspectRatio(requestedAspect, savedRefs[0]?.width, savedRefs[0]?.height);
  const downloadQuality = resolveDownloadQuality(requestedSize);
  const prompt = textParts.join("\n").trim() || "Enhance and refine the reference image naturally.";

  const images = await generateViaFlow({
    prompt,
    refFiles: savedRefs.map((r) => r.filePath),
    aspectRatio,
    downloadQuality,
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
  const n = Math.min(4, Math.max(1, Number(bodyObj?.n || 1)));
  const responseFormat = String(bodyObj?.response_format || "b64_json").toLowerCase();
  const savedRefs = [];
  for (const item of [].concat(bodyObj?.image || [], bodyObj?.images || [], bodyObj?.reference_images || []).slice(0, 3)) {
    if (typeof item === "string" && item.trim()) savedRefs.push(await saveRefImageFromData(item.trim()));
  }
  const aspectRatio = parseAspectRatio(bodyObj?.aspect_ratio || bodyObj?.size, savedRefs[0]?.width, savedRefs[0]?.height);
  const downloadQuality = resolveDownloadQuality(bodyObj?.image_size || bodyObj?.quality);
  const images = await generateViaFlow({
    prompt,
    refFiles: savedRefs.map((r) => r.filePath),
    aspectRatio,
    downloadQuality,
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
    const meta = inspectImageBuffer(f.data);
    const filePath = join(REF_DIR, `edit-${Date.now()}-${randomBytes(4).toString("hex")}${meta.ext}`);
    writeFileSync(filePath, f.data);
    savedRefs.push({ filePath, ...meta });
  }
  const images = await generateViaFlow({
    prompt: String(fields.prompt || "").trim() || "Edit and refine the image naturally.",
    refFiles: savedRefs.map((r) => r.filePath),
    aspectRatio: parseAspectRatio(fields.size || fields.aspect_ratio, savedRefs[0]?.width, savedRefs[0]?.height),
    downloadQuality: resolveDownloadQuality(fields.quality || fields.image_size),
    variants: Math.min(4, Math.max(1, Number(fields.n || 1))),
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
  const images = await generateViaFlow({
    prompt: textParts.join("\n").trim() || "Refine the reference image naturally.",
    refFiles: savedRefs.map((r) => r.filePath),
    aspectRatio: parseAspectRatio(
      bodyObj?.aspect_ratio || bodyObj?.size || bodyObj?.extra_body?.aspect_ratio,
      savedRefs[0]?.width,
      savedRefs[0]?.height,
    ),
    downloadQuality: resolveDownloadQuality(bodyObj?.image_size || bodyObj?.quality),
    variants: 1,
  });
  const img = images[0];
  const content = `![image](data:${img.mimeType};base64,${img.base64})`;
  const id = `chatcmpl-${randomUUID().slice(0, 12)}`;
  const created = Math.floor(Date.now() / 1000);
  if (isStream) {
    setCors(res);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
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

  // 面板轮询日志静默，不刷屏
  if (!pathname.startsWith("/api/panel/state")) {
    log("REQ", `[${reqId}] ${req.method} ${cleanPath}`);
  }

  try {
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
        flowMcpAlive: await isFlowMcpAlive(),
        flowProject: config.flowProjectName,
        defaultDownloadQuality: config.defaultDownloadQuality,
      });
    }

    // 3. 控制面板管理 API
    if (req.method === "GET" && pathname === "/api/panel/state") {
      config = loadConfig();
      const forceProbe = url.searchParams.get("probe") === "1";
      const [flowMcpAlive, flow] = await Promise.all([isFlowMcpAlive(), probeFlowQuick(forceProbe)]);
      return sendJson(res, 200, {
        config,
        flowMcpAlive,
        flow,
        browsers: detectBrowsers(config.customBrowserPath),
        activeBrowser: resolveBestBrowser(config.customBrowserPath),
        autostart: getAutostartStatus(),
        outputRoot: OUTPUT_ROOT,
        appRoot: APP_ROOT,
        activeRequest: activeRequest
          ? {
              id: activeRequest.id,
              elapsedSec: Math.round((Date.now() - activeRequest.startedAt) / 1000),
              promptPreview: activeRequest.promptPreview,
            }
          : null,
        recentLogs: recentLogs.slice(-30),
      });
    }

    if (req.method === "POST" && pathname === "/api/panel/config") {
      const patch = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      config = saveConfig(patch);
      log("INFO", "已更新网关设置", {
        quality: config.defaultDownloadQuality,
        pause: `${config.pauseMinSeconds}-${config.pauseMaxSeconds}s`,
        closeBrowserOnExit: config.closeBrowserOnExit,
      });
      return sendJson(res, 200, { ok: true, config });
    }

    if (req.method === "POST" && pathname === "/api/panel/autostart") {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString("utf8") || "{}");
      const autostart = setAutostart(Boolean(body.enabled));
      log("INFO", autostart.enabled ? "已开启开机自动启动" : "已关闭开机自动启动");
      return sendJson(res, 200, { ok: true, autostart });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-flow") {
      const result = await bringFlowBrowserToFront();
      lastFlowProbe.checkedAt = 0;
      log("INFO", "已唤起独立 Flow 浏览器", result);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === "POST" && pathname === "/api/panel/new-project") {
      const result = await callFlowApi("new_project", { title: config.flowProjectName || "FlowBridgeNB3" });
      lastFlowProbe.checkedAt = 0;
      log("INFO", "已在 Flow 新建项目", { project: config.flowProjectName });
      return sendJson(res, 200, { ok: true, result });
    }

    if (req.method === "POST" && pathname === "/api/panel/open-output") {
      mkdirSync(OUTPUT_ROOT, { recursive: true });
      spawn("explorer.exe", [OUTPUT_ROOT], { detached: true, stdio: "ignore" }).unref();
      return sendJson(res, 200, { ok: true, path: OUTPUT_ROOT });
    }

    if (req.method === "POST" && pathname === "/api/panel/clean-refs") {
      const removed = cleanupOldRefs(true);
      log("INFO", `手动清理临时参考图 ${removed} 个`);
      return sendJson(res, 200, { ok: true, removed });
    }

    if (req.method === "POST" && pathname === "/api/panel/shutdown") {
      log("INFO", "收到界面彻底退出指令，通知托盘宿主执行全量清理...");
      sendJson(res, 200, { ok: true });
      // 通知托盘宿主（读取 stdout 标记）立即执行完整进程树销毁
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

    // 5. 模型列表与余额探活
    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      const now = Math.floor(Date.now() / 1000);
      return sendJson(res, 200, {
        object: "list",
        data: EXPOSED_MODELS.map((id) => ({ id, object: "model", created: now, owned_by: "google-flow-local" })),
      });
    }
    if (req.method === "GET" && pathname === "/v1beta/models") {
      return sendJson(res, 200, {
        models: EXPOSED_MODELS.map((id) => ({
          name: `models/${id}`,
          displayName: id,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        })),
      });
    }
    if (req.method === "GET" && /^\/v1beta\/models\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split("/").pop());
      return sendJson(res, 200, {
        name: `models/${id}`,
        displayName: id,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      });
    }
    if (req.method === "GET" && (pathname === "/v1/dashboard/billing/subscription" || pathname === "/dashboard/billing/subscription")) {
      return sendJson(res, 200, { object: "billing_subscription", has_payment_method: true, hard_limit_usd: 999.0, system_hard_limit_usd: 999.0 });
    }
    if (req.method === "GET" && (pathname === "/v1/dashboard/billing/usage" || pathname === "/dashboard/billing/usage")) {
      return sendJson(res, 200, { object: "list", total_usage: 0 });
    }
    if (req.method === "GET" && (pathname === "/v1/token/quota" || pathname === "/api/user/self")) {
      return sendJson(res, 200, { success: true, data: { quota: 500000000, used_quota: 0, unlimited_quota: true } });
    }

    // 6. Gemini 原生生图
    if (req.method === "POST" && /\/models\/[^/:]+:(generateContent|streamGenerateContent)$/.test(pathname)) {
      const bodyObj = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      return await handleGeminiGenerate(req, res, pathname, bodyObj, pathname.endsWith(":streamGenerateContent"));
    }

    // 7. OpenAI Images Generations / Edits / Chat Completions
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
    const message = stripAnsi(err instanceof Error ? err.message : String(err));
    log("ERR", `[${reqId}] 处理失败`, { path: cleanPath, error: message });
    return sendJson(res, 500, { error: { code: 500, message, status: "INTERNAL", type: "flow_bridge_error" } });
  }
});

server.requestTimeout = 600_000;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 600_000;

server.listen(PORT, HOST, () => {
  log("INFO", "FlowBridge 网关已启动", {
    panel: `http://${HOST}:${PORT}/`,
    flowMcp: FLOW_BASE,
    quality: config.defaultDownloadQuality,
  });
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
