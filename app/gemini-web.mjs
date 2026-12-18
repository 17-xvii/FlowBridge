// Gemini 网页版 (https://gemini.google.com/image) 本地 CDP 生图驱动 & 官方 /usage 实时用量读取器
// 共享同一独立浏览器登录态，纯本机回环操作，不上传任何凭证或个人信息

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_DIR, FLOW_MCP_DIR } from "./config-store.mjs";

const GEMINI_USAGE_CACHE_PATH = join(DATA_DIR, "gemini-usage.json");
const GEMINI_CLASSIC_ASPECTS = [
  { label: "1:1", value: 1 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
  { label: "16:9", value: 16 / 9 },
  { label: "9:16", value: 9 / 16 },
];

let geminiQueueTail = Promise.resolve();
let geminiRunningCount = 0;

export function getGeminiWebInFlightCount() {
  return geminiRunningCount;
}

/**
 * 切回仅用 Flow 模式时，安全关闭独立浏览器里多余的 gemini.google.com 标签页，
 * 保证平时只用 Flow 时只保留 Flow 那一个页面（前提是浏览器至少还有其他非 Gemini 页面，绝不关掉整个浏览器）。
 */
export async function closeGeminiTabsViaCdp(cdpPort = 9333) {
  if (geminiRunningCount > 0) return { closed: 0 };
  const cdpBase = `http://127.0.0.1:${cdpPort}`;
  try {
    const [verRes, listRes] = await Promise.all([
      fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(1500) }),
      fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(1500) }),
    ]);
    if (!verRes.ok || !listRes.ok) return { closed: 0 };
    const ver = await verRes.json();
    const list = await listRes.json();
    const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === "page");
    const geminiPages = pages.filter((t) => /gemini\.google\.com/i.test(t.url || ""));
    const otherPages = pages.filter((t) => !/gemini\.google\.com/i.test(t.url || ""));
    if (!geminiPages.length || !otherPages.length || !ver.webSocketDebuggerUrl) {
      return { closed: 0 };
    }
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((ok, fail) => {
      ws.onopen = ok;
      ws.onerror = fail;
    });
    let id = 1;
    const send = (method, params = {}) =>
      new Promise((ok, fail) => {
        const myId = id++;
        const fn = (ev) => {
          const d = JSON.parse(ev.data);
          if (d.id === myId) {
            ws.removeEventListener("message", fn);
            d.error ? fail(new Error(d.error.message)) : ok(d.result);
          }
        };
        ws.addEventListener("message", fn);
        ws.send(JSON.stringify({ id: myId, method, params }));
      });
    let closed = 0;
    try {
      for (const tab of geminiPages) {
        await send("Target.closeTarget", { targetId: tab.id }).catch(() => {});
        closed++;
      }
      const flowTab = otherPages.find((t) => /flow\.google\.com|labs\.google/i.test(t.url || "")) || otherPages[0];
      if (flowTab?.id) {
        await send("Target.activateTarget", { targetId: flowTab.id }).catch(() => {});
      }
    } finally {
      try { ws.close(); } catch {}
    }
    return { closed };
  } catch {
    return { closed: 0 };
  }
}

export function loadGeminiUsageState() {
  try {
    if (existsSync(GEMINI_USAGE_CACHE_PATH)) {
      return JSON.parse(readFileSync(GEMINI_USAGE_CACHE_PATH, "utf8"));
    }
  } catch {
    // ignore
  }
  return {
    available: false,
    signedIn: false,
    tier: "",
    currentPercent: null,
    currentResetText: "",
    weeklyPercent: null,
    weeklyResetText: "",
    watermarkOff: null,
    checkedAt: null,
    error: "",
  };
}

function saveGeminiUsageState(state) {
  const record = {
    available: Boolean(state.available),
    signedIn: Boolean(state.signedIn),
    tier: state.tier || "",
    currentPercent: typeof state.currentPercent === "number" ? state.currentPercent : null,
    currentResetText: state.currentResetText || "",
    weeklyPercent: typeof state.weeklyPercent === "number" ? state.weeklyPercent : null,
    weeklyResetText: state.weeklyResetText || "",
    watermarkOff: typeof state.watermarkOff === "boolean" ? state.watermarkOff : null,
    checkedAt: new Date().toISOString(),
    error: state.error || "",
  };
  mkdirSync(dirname(GEMINI_USAGE_CACHE_PATH), { recursive: true });
  writeFileSync(GEMINI_USAGE_CACHE_PATH, JSON.stringify(record, null, 2), "utf8");
  return record;
}

export function mapAspectToGeminiWeb(aspectRatio) {
  if (!aspectRatio) return "1:1";
  if (GEMINI_CLASSIC_ASPECTS.some((a) => a.label === aspectRatio)) return aspectRatio;
  const m = String(aspectRatio).match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  const ratio = m ? Number(m[1]) / Number(m[2]) : 1;
  let best = GEMINI_CLASSIC_ASPECTS[0];
  let minDiff = Infinity;
  for (const item of GEMINI_CLASSIC_ASPECTS) {
    const diff = Math.abs(Math.log(ratio / item.value));
    if (diff < minDiff) {
      minDiff = diff;
      best = item;
    }
  }
  return best.label;
}

/**
 * 通过独立浏览器 CDP 在后台静默读取 https://gemini.google.com/usage 官方实时全端用量百分比
 * （无论在网页、手机还是本软件消耗的额度都会同步体现），读完立刻关闭临时标签页，不存姓名邮箱
 */
export async function fetchGeminiWebUsageViaCdp(cdpPort = 9333) {
  const cdpBase = `http://127.0.0.1:${cdpPort}`;
  const verRes = await fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(2500) });
  if (!verRes.ok) throw new Error("独立浏览器 CDP 端口未响应");
  const ver = await verRes.json();
  if (!ver.webSocketDebuggerUrl) throw new Error("无法获取浏览器 CDP 调试地址");

  const browserWs = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    browserWs.onopen = ok;
    browserWs.onerror = fail;
  });

  let bid = 1;
  const bSend = (method, params = {}) =>
    new Promise((ok, fail) => {
      const myId = bid++;
      const fn = (ev) => {
        const d = JSON.parse(ev.data);
        if (d.id === myId) {
          browserWs.removeEventListener("message", fn);
          d.error ? fail(new Error(d.error.message)) : ok(d.result);
        }
      };
      browserWs.addEventListener("message", fn);
      browserWs.send(JSON.stringify({ id: myId, method, params }));
    });

  let targetId = null;
  let pageWs = null;
  try {
    const created = await bSend("Target.createTarget", {
      url: "https://gemini.google.com/usage?hl=en",
      background: true,
    });
    targetId = created.targetId;

    let tab = null;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const list = await (await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      tab = list.find((t) => t.id === targetId);
      if (tab?.webSocketDebuggerUrl) break;
    }
    if (!tab?.webSocketDebuggerUrl) throw new Error("无法连接 Gemini 用量检测标签页");

    pageWs = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((ok, fail) => {
      pageWs.onopen = ok;
      pageWs.onerror = fail;
    });

    let pid = 1;
    const pSend = (method, params = {}) =>
      new Promise((ok, fail) => {
        const myId = pid++;
        const fn = (ev) => {
          const d = JSON.parse(ev.data);
          if (d.id === myId) {
            pageWs.removeEventListener("message", fn);
            d.error ? fail(new Error(d.error.message)) : ok(d.result);
          }
        };
        pageWs.addEventListener("message", fn);
        pageWs.send(JSON.stringify({ id: myId, method, params }));
      });

    await pSend("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});

    let bodyText = "";
    let pageUrl = "";
    for (let attempt = 0; attempt < 18; attempt++) {
      await new Promise((r) => setTimeout(r, 400));
      const r = await pSend("Runtime.evaluate", {
        expression: `JSON.stringify({ url: location.href, text: (document.body?.innerText || '') })`,
        returnByValue: true,
      });
      const parsed = JSON.parse(r?.result?.value || "{}");
      pageUrl = parsed.url || "";
      bodyText = parsed.text || "";
      if (/accounts\.google\.com/i.test(pageUrl)) {
        return saveGeminiUsageState({ available: false, signedIn: false, error: "独立浏览器尚未登录 Google 账号" });
      }
      if (/Current usage|Weekly limit|%\s*used/i.test(bodyText)) break;
    }

    const idx = bodyText.indexOf("Usage limits");
    const section = idx >= 0 ? bodyText.slice(idx, idx + 1800) : bodyText.slice(-1800);
    const headLines = section
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);

    let tier = "FREE";
    if (headLines.some((l) => /^(GOOGLE\s+AI\s+)?ULTRA$/i.test(l))) tier = "ULTRA";
    else if (headLines.some((l) => /^(GOOGLE\s+AI\s+)?PRO$/i.test(l))) tier = "PRO";
    else if (headLines.some((l) => /^(GOOGLE\s+AI\s+)?PLUS$/i.test(l))) tier = "PLUS";

    let currentPercent = null;
    let currentResetText = "";
    let weeklyPercent = null;
    let weeklyResetText = "";

    const curBlock = section.match(/Current usage[\s\S]{0,220}?(?=Weekly limit|Get\s+\d+x|Usage settings|$)/i)?.[0] || "";
    const curPctM = curBlock.match(/(\d+(?:\.\d+)?)\s*%\s*used/i);
    if (curPctM) currentPercent = Math.round(Number(curPctM[1]));
    const curResetM = curBlock.match(/Resets[^\n]+/i);
    if (curResetM) currentResetText = curResetM[0].trim();

    const wkBlock = section.match(/Weekly limit[\s\S]{0,220}?(?=Get\s+\d+x|Usage settings|$)/i)?.[0] || "";
    const wkPctM = wkBlock.match(/(\d+(?:\.\d+)?)\s*%\s*used/i);
    if (wkPctM) weeklyPercent = Math.round(Number(wkPctM[1]));
    const wkResetM = wkBlock.match(/Resets[^\n]+/i);
    if (wkResetM) weeklyResetText = wkResetM[0].trim();

    // 顺便检查 Media watermark 开关状态（只读，不改动，若 Pro 可用则返回状态）
    let watermarkOff = null;
    try {
      await pSend("Runtime.evaluate", { expression: `document.querySelector('[aria-label="Settings"]')?.click()` });
      await new Promise((r) => setTimeout(r, 450));
      await pSend("Runtime.evaluate", {
        expression: `[...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role=menuitem]')].find(e => /media watermark/i.test(e.innerText||''))?.click()`,
      });
      await new Promise((r) => setTimeout(r, 450));
      const wmRes = await pSend("Runtime.evaluate", {
        expression: `(() => {
          const off = [...document.querySelectorAll('.cdk-overlay-pane [role=menuitemradio], .cdk-overlay-pane button')].find(e => /^off$/i.test((e.innerText||'').trim()));
          return off ? (off.getAttribute('aria-checked') === 'true' ? 'off' : 'on') : 'none';
        })()`,
        returnByValue: true,
      });
      if (wmRes?.result?.value === "off") watermarkOff = true;
      else if (wmRes?.result?.value === "on") watermarkOff = false;
    } catch {
      // ignore
    }

    return saveGeminiUsageState({
      available: currentPercent !== null || weeklyPercent !== null || /Usage limits/i.test(section),
      signedIn: true,
      tier,
      currentPercent,
      currentResetText,
      weeklyPercent,
      weeklyResetText,
      watermarkOff,
      error: "",
    });
  } finally {
    try {
      if (pageWs) pageWs.close();
    } catch {}
    if (targetId) {
      await bSend("Target.closeTarget", { targetId }).catch(() => {});
    }
    try {
      browserWs.close();
    } catch {}
  }
}

async function loadPlaywright() {
  const pwPath = pathToFileURL(join(FLOW_MCP_DIR, "node_modules", "playwright-core", "index.mjs")).href;
  const mod = await import(pwPath);
  return mod.chromium;
}

/**
 * 通过独立浏览器 CDP 驱动 https://gemini.google.com/image 进行单张串行生图（x1）
 */
export function generateViaGeminiWeb(opts) {
  const jobPromise = geminiQueueTail.then(() => runGeminiWebSingle(opts));
  geminiQueueTail = jobPromise.catch(() => {});
  return jobPromise;
}

async function runGeminiWebSingle({
  cdpPort = 9333,
  prompt,
  refFiles = [],
  aspectRatio = "1:1",
  outputDir,
  timeoutSec = 240,
  inspectImageBuffer,
  onLog = () => {},
}) {
  geminiRunningCount++;
  const chromium = await loadPlaywright();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  let page = null;
  let createdOwnPage = false;

  try {
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error("独立浏览器未打开有效上下文，请先打开独立 Flow 浏览器登录 Google 账号。");

    // 复用已有的 gemini.google.com 标签页，或按需新建专属标签页（复用 Flow 同一份 Google 登录态，无需重新登录）
    page = ctx.pages().find((p) => /gemini\.google\.com/i.test(p.url()));
    if (!page) {
      page = await ctx.newPage();
      createdOwnPage = true;
    }
    await page.bringToFront().catch(() => {});

    const mappedAspect = mapAspectToGeminiWeb(aspectRatio);
    onLog("INFO", "已按需调出 Gemini 网页版通道生图", { aspect: mappedAspect, refCount: refFiles.length, promptLen: prompt.length });

    await page.goto("https://gemini.google.com/image?hl=en", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(2200);

    if (/accounts\.google\.com/i.test(page.url())) {
      throw new Error("独立浏览器尚未登录 Google 账号，请先在「配置」页点击「打开 Flow 浏览器 / 去登录」完成登录。");
    }

    // 若首次打开 Gemini 弹出简单引导/协议确认窗，尝试安全点击确认（严格排除退出/删除/升级）
    await page.evaluate(() => {
      const safeRe = /^(i\s+agree|agree|accept|continue|got\s+it|ok|use\s+gemini|我同意|同意|继续|知道了|确定)$/i;
      const forbidRe = /(sign\s*out|log\s*out|delete|remove|upgrade|cancel|退出|删除|升级|取消)/i;
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container')) {
        const st = getComputedStyle(dlg);
        if (st.display === "none" || st.visibility === "hidden") continue;
        for (const b of dlg.querySelectorAll('button, [role="button"]')) {
          const txt = (b.innerText || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
          if (txt && safeRe.test(txt) && !forbidRe.test(txt) && !b.disabled) {
            b.click();
            return true;
          }
        }
      }
      return false;
    }).catch(() => false);

    // 等待输入框出现
    const editor = page.locator('div.ql-editor[role="textbox"], div[contenteditable="true"][role="textbox"]').first();
    await editor.waitFor({ state: "visible", timeout: 25_000 }).catch(() => {
      throw new Error("Gemini 网页版生图输入框未能加载，请确认独立浏览器可正常访问 gemini.google.com。");
    });

    // 选择比例（5 种经典比例）
    try {
      const ratioBtn = page.locator("button").filter({ hasText: /^Aspect ratio$/i }).first();
      if (await ratioBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await ratioBtn.click();
        await page.waitForTimeout(400);
        const item = page.locator(".cdk-overlay-pane [role=menuitem], .cdk-overlay-pane [role=menuitemradio], .cdk-overlay-pane button")
          .filter({ hasText: new RegExp(`^${mappedAspect}$`) })
          .first();
        if (await item.isVisible({ timeout: 2000 }).catch(() => false)) {
          await item.click();
          await page.waitForTimeout(400);
        } else {
          await page.keyboard.press("Escape");
        }
      }
    } catch {
      // 比例设置失败不阻断生图
    }

    // 上传参考图（最多 3 张）
    const refs = refFiles.slice(0, 3).filter((f) => existsSync(f));
    if (refs.length > 0) {
      const fileInput = page.locator('input[type="file"][accept*="image"]').first();
      await fileInput.setInputFiles(refs);
      await page.waitForTimeout(Math.min(6000, 1800 + refs.length * 1200));
    }

    // 记录发送前已有的图片 URL，避免误抓模板图
    const beforeUrls = await page.evaluate(() => {
      return [...document.querySelectorAll("img")]
        .filter((i) => i.src && i.naturalWidth >= 256)
        .map((i) => i.src);
    });

    // 写入提示词（insertText 100% 保留原始字符）
    await editor.click();
    await page.waitForTimeout(200);
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(450);

    // 点击发送按钮（或按 Enter）
    const sendBtn = page.locator('button[aria-label*="Send"], button.send-button, button[aria-label*="Submit"]').first();
    if (await sendBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await sendBtn.click();
    } else {
      await page.keyboard.press("Enter");
    }

    const deadline = Date.now() + Math.max(90, Number(timeoutSec || 240)) * 1000;
    let foundImgSrc = null;
    let stableCount = 0;
    let lastSrc = "";

    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);

      const probe = await page.evaluate((prevList) => {
        const prev = new Set(prevList);
        const body = document.body?.innerText || "";
        // 检测是否撞限或安全拒画
        const limitHit = /you'?ve reached your (image|usage) limit|limit reached|resets at|too many requests/i.test(body);
        const modelMsgs = [...document.querySelectorAll("model-response, message-content, .response-container, generated-image, single-image")];
        const imgs = [];
        for (const img of document.querySelectorAll("img")) {
          const src = img.src || "";
          if (!src || prev.has(src)) continue;
          if (/googleusercontent\.com|blob:|data:image\//i.test(src) && img.naturalWidth >= 400 && img.naturalHeight >= 400) {
            // 排除头像图标
            if (/=s(32|48|64|96)-c/i.test(src)) continue;
            imgs.push({ src, w: img.naturalWidth, h: img.naturalHeight });
          }
        }
        const generating = Boolean(
          document.querySelector('[aria-label*="Stop"], button[aria-label*="Stop response"], .loading-indicator, mat-progress-bar'),
        );
        const lastMsgText = modelMsgs.length ? (modelMsgs[modelMsgs.length - 1].innerText || "").trim().slice(0, 260) : "";
        return { limitHit, imgs, generating, lastMsgText };
      }, beforeUrls);

      if (probe.limitHit && probe.imgs.length === 0) {
        throw new Error("Gemini 网页版当前 5 小时 / 周额度已达上限，请等待重置或切回 Google Flow 渠道。");
      }

      if (probe.imgs.length > 0) {
        const candidate = probe.imgs[probe.imgs.length - 1];
        if (candidate.src === lastSrc && !probe.generating) {
          stableCount++;
        } else {
          lastSrc = candidate.src;
          stableCount = probe.generating ? 0 : 1;
        }
        if (stableCount >= 2) {
          foundImgSrc = candidate.src;
          break;
        }
      } else if (!probe.generating && probe.lastMsgText && Date.now() > deadline - (Math.max(90, timeoutSec) - 25) * 1000) {
        // 如果停止生成超过 25 秒且只回了纯文字没图，提早给出明确提示
        if (/cannot generate|can't generate|unable to|policy|无法生成|不能生成/i.test(probe.lastMsgText)) {
          throw new Error(`Gemini 网页版未出图（回复：${probe.lastMsgText.slice(0, 120)}）`);
        }
      }
    }

    if (!foundImgSrc) {
      throw new Error("等待 Gemini 网页版出图超时（可能触发了平台纯文本回复或当前 5 小时限额，请查看独立浏览器中的 Gemini 标签页）。");
    }

    // 优先通过原图 =s0 URL 在页面同源上下文拉取最高清未压缩原图
    const highResUrl = /googleusercontent\.com/i.test(foundImgSrc)
      ? foundImgSrc.replace(/=[a-z]\d+[^?#&]*/i, "=s0")
      : foundImgSrc;

    const dlResult = await page.evaluate(async ({ primary, fallback }) => {
      async function grab(u) {
        const r = await fetch(u, { credentials: "include" });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const blob = await r.blob();
        const arr = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < arr.length; i += 0x8000) {
          bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
        }
        return { base64: btoa(bin), type: blob.type || "image/png" };
      }
      try {
        return await grab(primary);
      } catch {
        return await grab(fallback);
      }
    }, { primary: highResUrl, fallback: foundImgSrc });

    const buf = Buffer.from(dlResult.base64, "base64");
    const meta = inspectImageBuffer ? inspectImageBuffer(buf) : { mime: dlResult.type || "image/png", ext: ".png", width: null, height: null };
    const destDir = join(outputDir, "GeminiWeb");
    mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filePath = join(destDir, `gemini-${stamp}${meta.ext || ".png"}`);
    writeFileSync(filePath, buf);

    return {
      filePath,
      mimeType: meta.mime || "image/png",
      width: meta.width,
      height: meta.height,
      base64: dlResult.base64,
      mappedAspect,
    };
  } finally {
    geminiRunningCount = Math.max(0, geminiRunningCount - 1);
    // 保留复用页或若刚新建可保留避免重复冷启，仅断开 CDP 客户端连接不关用户浏览器
    if (createdOwnPage && page) {
      // 保留该标签页方便下次复用与用户查看
    }
    try {
      await browser.close();
    } catch {}
  }
}
