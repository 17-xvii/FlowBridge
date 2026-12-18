import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./config-store.mjs";

const ACCOUNT_CACHE_PATH = join(DATA_DIR, "account-state.json");
const LEDGER_PATH = join(DATA_DIR, "usage-ledger.json");

// Google Flow Nano Banana 3 各会员档位权限与每日参考额度（24h 滚动周期，失败不计）
export const TIER_SPECS = {
  unknown: {
    id: "unknown",
    label: "待检测会员档位",
    badge: "WAIT",
    allowedQualities: ["original", "upscaled"],
    maxResolutionLabel: "2K 原生 / 2K 放大（待检测）",
    quotas: { daily1k: 20, daily2k: 0, daily2kUpscale: 200, daily4k: 0, daily8k: 0 },
  },
  free: {
    id: "free",
    label: "普通免费账号 (Free)",
    badge: "FREE",
    allowedQualities: ["original", "upscaled"],
    maxResolutionLabel: "1K 原生 / 2K 放大",
    quotas: { daily1k: 20, daily2k: 0, daily2kUpscale: 200, daily4k: 0, daily8k: 0 },
  },
  plus: {
    id: "plus",
    label: "Google AI Plus",
    badge: "PLUS",
    allowedQualities: ["original", "upscaled"],
    maxResolutionLabel: "2K 原生 / 2K 放大",
    quotas: { daily1k: 150, daily2k: 75, daily2kUpscale: 500, daily4k: 0, daily8k: 0 },
  },
  pro: {
    id: "pro",
    label: "Google AI Pro",
    badge: "PRO",
    allowedQualities: ["original", "upscaled"],
    maxResolutionLabel: "2K 原生 / 2K 放大",
    quotas: { daily1k: 150, daily2k: 75, daily2kUpscale: 500, daily4k: 0, daily8k: 0 },
  },
  ultra: {
    id: "ultra",
    label: "Google AI Ultra",
    badge: "ULTRA",
    allowedQualities: ["original", "upscaled", "upscaled_4k", "upscaled_8k"],
    maxResolutionLabel: "最高 8K 放大全解锁",
    quotas: { daily1k: 600, daily2k: 300, daily2kUpscale: 500, daily4k: 200, daily8k: 50 },
  },
};

// 官方 Gemini NB3 API 参考单价（美元/张），用于计算“今日已省”
const API_USD_PRICE = {
  "1k": 0.0336,
  "2k": 0.0504,
  "4k": 0.113,
  "8k": 0.3402,
};

function todayKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function loadAccountState() {
  try {
    if (existsSync(ACCOUNT_CACHE_PATH)) {
      const parsed = JSON.parse(readFileSync(ACCOUNT_CACHE_PATH, "utf8"));
      const tier = TIER_SPECS[parsed.tier] ? parsed.tier : "unknown";
      return {
        tier,
        rawBadge: parsed.rawBadge || "",
        creditsRemaining: typeof parsed.creditsRemaining === "number" ? parsed.creditsRemaining : null,
        creditsResetText: parsed.creditsResetText || "",
        detectedAt: parsed.detectedAt || null,
        spec: TIER_SPECS[tier],
      };
    }
  } catch {
    // ignore
  }
  return {
    tier: "unknown",
    rawBadge: "",
    creditsRemaining: null,
    creditsResetText: "",
    detectedAt: null,
    spec: TIER_SPECS.unknown,
  };
}

export function saveAccountState(state) {
  const tier = TIER_SPECS[state.tier] ? state.tier : "unknown";
  const record = {
    tier,
    rawBadge: state.rawBadge || "",
    creditsRemaining: typeof state.creditsRemaining === "number" ? state.creditsRemaining : null,
    creditsResetText: state.creditsResetText || "",
    detectedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(ACCOUNT_CACHE_PATH), { recursive: true });
  writeFileSync(ACCOUNT_CACHE_PATH, JSON.stringify(record, null, 2), "utf8");
  return { ...record, spec: TIER_SPECS[tier] };
}

/**
 * 按账号会员权限自动限制/降级分辨率档位：
 * - Ultra: 全解锁 1K / 2K / 4K / 8K
 * - Pro / Plus / Free: 最高解锁 2K（请求 4K/8K 时自动平滑降级为 2K）
 */
export function enforceTierQuality(requestedQuality, tier) {
  const spec = TIER_SPECS[tier] || TIER_SPECS.pro;
  if (spec.allowedQualities.includes(requestedQuality)) {
    return { quality: requestedQuality, downgraded: false, reason: "" };
  }
  const fallback = spec.allowedQualities.includes("upscaled") ? "upscaled" : "original";
  return {
    quality: fallback,
    downgraded: true,
    reason: `当前账号为 ${spec.label}，未解锁 ${requestedQuality.replace("upscaled_", "").toUpperCase()}，已自动降级为 2K`,
  };
}

/**
 * 通过 CDP 从已登录的 Google Flow 窗口自动读取会员档位（FREE / PLUS / PRO / ULTRA）和视频积分
 * 仅在队列空闲时调用，读完立刻关闭账号浮层；不保存任何个人姓名或邮箱，保护隐私。
 */
export async function detectFlowAccountTierViaCdp(cdpPort = 9333) {
  const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!listRes.ok) throw new Error("独立 Flow 浏览器 CDP 端口未响应");
  const list = await listRes.json();
  const page = list.find((t) => t.type === "page" && /flow\.google\.com/i.test(t.url));
  if (!page?.webSocketDebuggerUrl) throw new Error("未找到 Google Flow 标签页");
  if (/\/about\b|accounts\.google\.com/i.test(page.url)) {
    throw new Error("Google Flow 尚未登录");
  }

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

  const pressEsc = async () => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
  };

  try {
    // 开启焦点模拟，避免独立 Flow 浏览器在后台时 Angular 账号面板被节流不渲染详情
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    // 清理可能残留的旧遮罩/浮层
    await send("Runtime.evaluate", {
      expression: `(() => {
        const closeBtn = document.querySelector('.flow-account-panel-overlay .close-btn');
        if (closeBtn) closeBtn.click();
        const bd = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
        if (bd) bd.click();
      })()`,
    }).catch(() => {});
    await pressEsc();
    await new Promise((r) => setTimeout(r, 250));

    // 优先点击真正的账号按钮 [aria-label="Account details"]（外层 role="button"）
    const clicked = await send("Runtime.evaluate", {
      expression: `(() => {
        const btn =
          document.querySelector('[aria-label="Account details"]') ||
          document.querySelector('[aria-label*="账号详情"], [aria-label*="帳戶詳細資料"]') ||
          document.querySelector('a[aria-label*="Google Account"], a[aria-label*="Google 账号"]');
        if (btn) { btn.click(); return btn.getAttribute('aria-label') || 'clicked'; }
        return 'none';
      })()`,
      returnByValue: true,
    });
    if (clicked?.result?.value === "none") {
      throw new Error("未在 Flow 顶部栏找到账号头像按钮");
    }

    // 轮询最多 4.5 秒，直到账号详情（user-details / credits / 徽章）真正加载完成
    let combined = "";
    let hasUserDetails = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((r) => setTimeout(r, 300));
      const readRes = await send("Runtime.evaluate", {
        expression: `(() => {
          const pane = document.querySelector('.flow-account-panel-overlay') || document.querySelector('[role=dialog][aria-label*="Account"]');
          const text = pane ? (pane.innerText || '') : [...document.querySelectorAll('.cdk-overlay-pane, [role=dialog]')].map(e => e.innerText || '').join('\\n');
          const detailsText = (document.querySelector('.flow-account-panel-overlay .user-details')?.innerText || '').trim();
          return JSON.stringify({ text, hasDetails: detailsText.length > 0 || /credits?|积分|積分/i.test(text) });
        })()`,
        returnByValue: true,
      });
      const parsed = JSON.parse(readRes?.result?.value || "{}");
      combined = parsed.text || "";
      hasUserDetails = Boolean(parsed.hasDetails);
      if (hasUserDetails && (/credits?|积分|積分/i.test(combined) || attempt >= 4)) break;
    }

    // 读完立即关闭账号弹窗（点内置 .close-btn + Esc 兜底）
    await send("Runtime.evaluate", {
      expression: `(() => {
        const closeBtn =
          document.querySelector('.flow-account-panel-overlay .close-btn') ||
          [...document.querySelectorAll('.cdk-overlay-pane button')].find(
            b => /^close$/i.test((b.getAttribute('aria-label')||'').trim()) || /^close$/i.test((b.innerText||'').trim())
          );
        if (closeBtn) closeBtn.click();
      })()`,
    }).catch(() => {});
    await pressEsc();
    await new Promise((r) => setTimeout(r, 150));

    if (!combined.trim() || !hasUserDetails) {
      throw new Error("账号详情卡片尚未加载完成，请先点一次「打开 Flow 浏览器」唤醒页面后再重试");
    }

    // 精准识别会员档位（严格按行或关键词匹配 ULTRA > PRO > PLUS > FREE）
    const lines = combined
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    let tier = "free";
    let rawBadge = "FREE";
    if (lines.some((l) => /^(GOOGLE\s+AI\s+)?ULTRA$/i.test(l)) || /\bAI\s+Ultra\b/i.test(combined)) {
      tier = "ultra";
      rawBadge = "ULTRA";
    } else if (lines.some((l) => /^(GOOGLE\s+AI\s+)?PRO$/i.test(l)) || /\bAI\s+Pro\b/i.test(combined)) {
      tier = "pro";
      rawBadge = "PRO";
    } else if (lines.some((l) => /^(GOOGLE\s+AI\s+)?PLUS$/i.test(l)) || /\bAI\s+Plus\b/i.test(combined)) {
      tier = "plus";
      rawBadge = "PLUS";
    }

    // 读取剩余 Google Flow credits 和重置时间
    let creditsRemaining = null;
    const cm =
      combined.match(/([\d,]+)\s*Google Flow credits?/i) ||
      combined.match(/([\d,]+)\s*credits?/i) ||
      combined.match(/([\d,]+)\s*个?\s*(?:Google Flow\s*)?(?:积分|積分|点数)/i);
    if (cm) {
      const n = Number(cm[1].replace(/,/g, ""));
      if (!Number.isNaN(n)) creditsRemaining = n;
    }
    let creditsResetText = "";
    const rm = combined.match(/Resets\s+[^\n]+/i) || combined.match(/(?:将于|將於|重置)[^\n]+/i);
    if (rm) creditsResetText = rm[0].trim();

    return saveAccountState({ tier, rawBadge, creditsRemaining, creditsResetText });
  } finally {
    await send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    ws.close();
  }
}

// ---------- 本地 24 小时滚动额度计费账本（与 Google Flow 官方 24h 滚动池口径对齐） ----------

const ROLLING_WINDOW_MS = 24 * 3600 * 1000;
const EVENT_RETENTION_MS = 48 * 3600 * 1000;

function emptyDayLedger(dateStr) {
  return {
    date: dateStr,
    totalImages: 0,
    geminiImages: 0,
    byTier: { "1k": 0, "2k": 0, "4k": 0, "8k": 0 },
    byModel: {},
    savedUsd: 0,
    updatedAt: new Date().toISOString(),
  };
}

function migrateDaysToEventsIfNeeded(ledger) {
  if (Array.isArray(ledger.events)) return ledger;
  const now = Date.now();
  const events = [];
  for (const entry of Object.values(ledger.days || {})) {
    const ts = Date.parse(entry?.updatedAt || "");
    if (!Number.isFinite(ts) || now - ts > EVENT_RETENTION_MS) continue;
    const byTier = entry?.byTier || {};
    const modelKeys = Object.keys(entry?.byModel || {});
    const fallbackModel = modelKeys[0] || "Nano Banana 3";
    for (const bucket of ["1k", "2k", "4k", "8k"]) {
      const cnt = Math.max(0, Number(byTier[bucket] || 0));
      for (let i = 0; i < cnt; i++) {
        events.push({ ts, engine: "flow", bucket, model: fallbackModel });
      }
    }
    const gCnt = Math.max(0, Number(entry?.geminiImages || 0));
    for (let i = 0; i < gCnt; i++) {
      events.push({ ts, engine: "gemini", bucket: "2k", model: "Gemini 网页版" });
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  ledger.events = events;
  ledger.flowResetAt = Number(ledger.flowResetAt || 0);
  ledger.geminiResetAt = Number(ledger.geminiResetAt || 0);
  return ledger;
}

function loadFullLedger() {
  try {
    if (existsSync(LEDGER_PATH)) {
      const parsed = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
      return migrateDaysToEventsIfNeeded(parsed && typeof parsed === "object" ? parsed : { days: {} });
    }
  } catch {
    // ignore
  }
  return { days: {}, events: [], flowResetAt: 0, geminiResetAt: 0 };
}

function saveFullLedger(ledger) {
  // 仅保留最近 30 天汇总与最近 48 小时逐张事件
  const keys = Object.keys(ledger.days || {}).sort();
  if (keys.length > 30) {
    for (const k of keys.slice(0, keys.length - 30)) delete ledger.days[k];
  }
  const keepAfter = Date.now() - EVENT_RETENTION_MS;
  if (Array.isArray(ledger.events)) {
    ledger.events = ledger.events.filter((e) => Number(e?.ts || 0) >= keepAfter).slice(-3000);
  }
  mkdirSync(dirname(LEDGER_PATH), { recursive: true });
  writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2), "utf8");
}

function bucketFromImage(width, height, quality) {
  const maxSide = Math.max(Number(width || 0), Number(height || 0));
  if (quality === "upscaled_8k" || maxSide >= 6500) return "8k";
  if (quality === "upscaled_4k" || maxSide >= 3500) return "4k";
  if (quality === "upscaled" || maxSide >= 1700) return "2k";
  return "1k";
}

export function recordGeneratedImages({ modelName, quality, images = [] }) {
  if (!images.length) return getTodayUsageSummary();
  const ledger = loadFullLedger();
  const now = Date.now();
  const day = todayKey();
  const entry = ledger.days[day] || emptyDayLedger(day);

  for (const img of images) {
    const bucket = bucketFromImage(img.width, img.height, quality);
    const mKey = modelName || "Nano Banana 3";
    entry.totalImages += 1;
    entry.byTier[bucket] = (entry.byTier[bucket] || 0) + 1;
    entry.byModel[mKey] = (entry.byModel[mKey] || 0) + 1;
    entry.savedUsd = Number((entry.savedUsd + (API_USD_PRICE[bucket] || 0.0504)).toFixed(4));
    ledger.events.push({ ts: now, engine: "flow", bucket, model: mKey });
  }
  entry.updatedAt = new Date(now).toISOString();
  ledger.days[day] = entry;
  saveFullLedger(ledger);
  return getTodayUsageSummary();
}

export function recordGeminiGeneratedImages(count = 1) {
  const n = Math.max(0, Number(count || 0));
  if (!n) return getTodayUsageSummary();
  const ledger = loadFullLedger();
  const now = Date.now();
  const day = todayKey();
  const entry = ledger.days[day] || emptyDayLedger(day);
  entry.geminiImages = (entry.geminiImages || 0) + n;
  entry.updatedAt = new Date(now).toISOString();
  ledger.days[day] = entry;
  for (let i = 0; i < n; i++) {
    ledger.events.push({ ts: now, engine: "gemini", bucket: "2k", model: "Gemini 网页版" });
  }
  saveFullLedger(ledger);
  return getTodayUsageSummary();
}

export function resetTodayUsage() {
  const ledger = loadFullLedger();
  const now = Date.now();
  const day = todayKey();
  const prevGemini = ledger.days[day]?.geminiImages || 0;
  const fresh = emptyDayLedger(day);
  fresh.geminiImages = prevGemini;
  ledger.days[day] = fresh;
  ledger.flowResetAt = now;
  ledger.events = (ledger.events || []).filter((e) => e.engine !== "flow");
  saveFullLedger(ledger);
  return getTodayUsageSummary();
}

export function resetGeminiTodayUsage() {
  const ledger = loadFullLedger();
  const now = Date.now();
  const day = todayKey();
  const entry = ledger.days[day] || emptyDayLedger(day);
  entry.geminiImages = 0;
  entry.updatedAt = new Date(now).toISOString();
  ledger.days[day] = entry;
  ledger.geminiResetAt = now;
  ledger.events = (ledger.events || []).filter((e) => e.engine !== "gemini");
  saveFullLedger(ledger);
  return getTodayUsageSummary();
}

function formatHm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function getTodayUsageSummary(accountState = loadAccountState(), customDailyLimit = 0, defaultModel = "Nano Banana 3") {
  const ledger = loadFullLedger();
  const now = Date.now();
  const day = todayKey();
  const flowCutoff = Math.max(now - ROLLING_WINDOW_MS, Number(ledger.flowResetAt || 0));
  const gemCutoff = Math.max(now - ROLLING_WINDOW_MS, Number(ledger.geminiResetAt || 0));

  const flowEvents = (ledger.events || []).filter((e) => e.engine === "flow" && Number(e.ts || 0) >= flowCutoff);
  const gemEvents = (ledger.events || []).filter((e) => e.engine === "gemini" && Number(e.ts || 0) >= gemCutoff);

  const byTier = { "1k": 0, "2k": 0, "4k": 0, "8k": 0 };
  const byModel = {};
  let savedUsd = 0;
  for (const e of flowEvents) {
    const b = byTier[e.bucket] !== undefined ? e.bucket : "2k";
    byTier[b] += 1;
    const m = e.model || "Nano Banana 3";
    byModel[m] = (byModel[m] || 0) + 1;
    savedUsd += API_USD_PRICE[b] || 0.0504;
  }

  // 计算最早一批 24 小时后滚出恢复的时间点
  let nextRestoreLabel = "";
  if (flowEvents.length > 0) {
    const earliestTs = Math.min(...flowEvents.map((e) => Number(e.ts || now)));
    const batchCnt = flowEvents.filter((e) => Number(e.ts || 0) - earliestTs <= 10 * 60 * 1000).length;
    nextRestoreLabel = `最早 ${formatHm(earliestTs + ROLLING_WINDOW_MS)} 恢复 +${batchCnt} 张`;
  }

  const spec = accountState?.spec || TIER_SPECS.unknown;
  const q = spec.quotas;
  const isLightModel = /2\.1|lite/i.test(String(defaultModel || ""));

  // 轻量模型（NB 2.1 / 2 Lite）在 Flow 属于高吞吐动态池，与须知/设置页参考档位保持严格一致
  const light1k = spec.id === "ultra" ? 1000 : spec.id === "pro" || spec.id === "plus" ? 300 : 100;
  const light2k = spec.id === "ultra" ? 600 : spec.id === "pro" || spec.id === "plus" ? 150 : 0;

  // 构建面向当前会员档位的进度条列表（固定主+副 2 条核心条，保证与 Gemini 卡片视觉等价；Ultra 额外展示 4K/8K 放大条）
  const bars = [];
  if (spec.id === "free" || spec.id === "unknown") {
    const lim1k = customDailyLimit > 0 ? customDailyLimit : (isLightModel ? light1k : q.daily1k);
    bars.push({ key: "1k", label: "1K 原生额度", used: byTier["1k"] || 0, limit: lim1k, dynamic: isLightModel });
    bars.push({ key: "2k", label: "2K 放大额度", used: byTier["2k"] || 0, limit: q.daily2kUpscale, dynamic: isLightModel });
  } else if (spec.id === "ultra") {
    const lim2k = customDailyLimit > 0 ? customDailyLimit : (isLightModel ? light2k : q.daily2k);
    bars.push({ key: "2k", label: "2K 原生额度", used: byTier["2k"] || 0, limit: lim2k, dynamic: isLightModel });
    bars.push({ key: "1k", label: "1K 原生额度", used: byTier["1k"] || 0, limit: isLightModel ? light1k : q.daily1k, dynamic: isLightModel });
    bars.push({ key: "4k", label: "4K 放大额度", used: byTier["4k"] || 0, limit: q.daily4k, dynamic: false });
    bars.push({ key: "8k", label: "8K 放大额度", used: byTier["8k"] || 0, limit: q.daily8k, dynamic: false });
  } else {
    // Pro / Plus
    const lim2k = customDailyLimit > 0 ? customDailyLimit : (isLightModel ? light2k : q.daily2k);
    bars.push({ key: "2k", label: "2K 原生额度", used: byTier["2k"] || 0, limit: lim2k, dynamic: isLightModel });
    bars.push({ key: "1k", label: "1K 原生额度", used: byTier["1k"] || 0, limit: isLightModel ? light1k : q.daily1k, dynamic: isLightModel });
  }

  return {
    date: day,
    windowHours: 24,
    totalImages: flowEvents.length,
    geminiImages: gemEvents.length,
    nextRestoreLabel,
    isLightModel,
    modelNote: isLightModel ? "轻量模型 24h 动态高额度参考" : "Nano Banana 3 24h 滚动参考",
    byTier,
    byModel,
    savedUsd: Number(savedUsd.toFixed(2)),
    savedCny: Number((savedUsd * 7.25).toFixed(2)),
    bars,
  };
}
