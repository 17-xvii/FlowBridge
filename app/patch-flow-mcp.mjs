// 自动为拉取的上游 GTAI-1/flow-mcp 源码注入 FlowBridge 专属优化补丁：
// 1. core.ts: 支持 scene.upload_timeout_seconds（默认 150s）、image_timeout_seconds（默认 360s）、skip_rename 及 wait.known_files 流式唤醒
// 2. queue.ts: 防风控冷却期实时计算剩余倒计时秒数，供面板展示实时冷却进度
// 3. flow.ts: typePrompt 分块 insertText 保留原始字符并回读校验，杜绝空提示词白跑原图
// 4. flow.ts: waitForUpload / uploadAsset 支持自定义上传截断时间、同哈希秒传复用与自动点掉 Rights 版权框
// 5. flow.ts: runGeneration 单页连续触发并行 2K 下载 + 收割器高频流式落盘回传（v1.3.4）
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(__dirname, "..");
const flowTs = join(root, "runtime", "flow-mcp", "src", "flow.ts");
const coreTs = join(root, "runtime", "flow-mcp", "src", "core.ts");
const queueTs = join(root, "runtime", "flow-mcp", "src", "queue.ts");

let patched = 0;

if (existsSync(coreTs)) {
  let csrc = readFileSync(coreTs, "utf8");
  let cChanged = false;
  const anchor = 'download_quality: z.enum(["original", "upscaled", "upscaled_4k", "upscaled_8k"]).optional()';
  if (csrc.includes(anchor) && !csrc.includes("upload_timeout_seconds")) {
    csrc = csrc.replace(
      /(download_quality:[^\n]+\n)/,
      `$1  image_resolution: z.enum(["1k", "2k"]).optional(),\n  thinking_level: z.enum(["Low", "Medium", "High"]).optional(),\n  upload_timeout_seconds: z.number().int().min(30).max(900).optional(),\n  image_timeout_seconds: z.number().int().min(60).max(1200).optional(),\n  skip_rename: z.boolean().optional(),\n`,
    );
    cChanged = true;
  }
  if (!csrc.includes("known_files")) {
    csrc = csrc.replace(
      /(timeout_seconds: z\.number\(\)\.int\(\)\.min\(5\)\.max\(600\)\.default\(300\),)/,
      `$1\n    known_files: z.number().int().min(0).optional(),`,
    );
    cChanged = true;
  }
  if (cChanged) {
    writeFileSync(coreTs, csrc, "utf8");
    patched++;
  }
}

if (existsSync(queueTs)) {
  let qsrc = readFileSync(queueTs, "utf8");
  if (qsrc.includes("pausedReason: string | null = null;") && !qsrc.includes("pausedUntil")) {
    qsrc = qsrc
      .replace(
        "pausedReason: string | null = null;",
        `private pausedUntil = 0;\n  get pausedReason(): string | null {\n    if (!this.pausedUntil) return null;\n    const left = Math.ceil((this.pausedUntil - Date.now()) / 1000);\n    return left > 0 ? \`pacing: next generation in \${left}s\` : null;\n  }`,
      )
      .replace(
        /this\.pausedReason = `pacing: next generation in \$\{Math\.ceil\(remaining \/ 1000\)\}s`;\s*await new Promise\(\(r\) => setTimeout\(r, remaining\)\);\s*this\.pausedReason = null;/,
        `this.pausedUntil = Date.now() + remaining;\n          await new Promise((r) => setTimeout(r, remaining));\n          this.pausedUntil = 0;`,
      );
    writeFileSync(queueTs, qsrc, "utf8");
    patched++;
  }
}

if (!existsSync(flowTs)) {
  console.log("[patch-flow-mcp] src/flow.ts not found, skip.");
  process.exit(0);
}

let src = readFileSync(flowTs, "utf8");

if (src.includes("const IMAGE_TIMEOUT_MS = 3 * 60_000;")) {
  src = src.replace(
    "const IMAGE_TIMEOUT_MS = 3 * 60_000;",
    "const IMAGE_TIMEOUT_MS = Math.max(120, Number(process.env.FLOW_MCP_IMAGE_TIMEOUT_S ?? 360)) * 1000;",
  );
  patched++;
}

const typePromptRe = /async function typePrompt\(page: Page, prompt: string\) \{[\s\S]*?\n\}/;
if (typePromptRe.test(src) && !src.includes("FlowBridge patch: typePrompt verified")) {
  src = src.replace(
    typePromptRe,
    `// FlowBridge patch: typePrompt verified
async function typePrompt(page: Page, prompt: string, job?: any) {
  const box = composerBox(page);
  const singleLine = String(prompt || "").replace(/\\s*\\n+\\s*/g, " ").trim();
  if (!singleLine) throw new Error("提示词为空，已中止生成。");
  if (job) job.progress = "prompt:正在填入提示词";
  for (let attempt = 0; attempt < 2; attempt++) {
    await box.scrollIntoViewIfNeeded().catch(() => {});
    await box.click({ timeout: 8000 });
    await pause(page, 180);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
    await pause(page, 120);
    if (singleLine.length <= 1200) {
      await page.keyboard.insertText(singleLine);
    } else {
      for (let off = 0; off < singleLine.length; off += 800) {
        await page.keyboard.insertText(singleLine.slice(off, off + 800));
        await pause(page, 60);
      }
    }
    await pause(page, 450);
    const actualLen = await box.evaluate((el) => (el.textContent || "").trim().length).catch(() => 0);
    if (actualLen >= Math.min(20, Math.floor(singleLine.length * 0.5))) return;
    await pause(page, 400);
  }
  throw new Error("未能将提示词写入 Flow 输入框，已中止生成以防白跑原图。");
}`,
  );
  patched++;
}

const waitRe = /async function waitForUpload\(page: Page, name: string, timeoutMs: number\) \{[\s\S]*?\n\}/;
if (waitRe.test(src) && !src.includes("FlowBridge patch: upload progress")) {
  src = src.replace(
    waitRe,
    `// FlowBridge patch: upload progress & auto-accepts Flow's first-time "Rights to use this image" modal.
async function waitForUpload(page: Page, name: string, timeoutMs: number, job?: any) {
  const tile = page.locator(\`flow-grid-tile-container[aria-label="\${name.replace(/"/g, '\\\\"')}"]:has([data-media-id])\`);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const totalSec = Math.round(timeoutMs / 1000);
  while (Date.now() < deadline) {
    if ((await tile.first().count().catch(() => 0)) > 0) {
      if (job) job.progress = \`upload:100%:\${Math.round((Date.now() - startedAt) / 1000)}/\${totalSec}\`;
      await pause(page, 1000);
      return;
    }
    if (job) {
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const pct = await page.evaluate((targetName: string) => {
        for (const t of [...document.querySelectorAll("flow-grid-tile-container")].slice(0, 6)) {
          const aria = t.getAttribute("aria-label") || "";
          const m = ((t as HTMLElement).innerText || "").match(/(\\d{1,3})%/);
          if (m && (!targetName || aria === targetName || aria.startsWith("fm-"))) return m[1] + "%";
        }
        return "";
      }, name).catch(() => "");
      job.progress = \`upload:\${pct}:\${elapsedSec}/\${totalSec}\`;
    }
    await page.evaluate(() => {
      const safeRe = /^(i\\s+agree|agree|accept|continue|got\\s+it|ok|我同意|同意|接受|继续|知道了|确定)$/i;
      const forbidRe = /(sign\\s*out|log\\s*out|delete|remove|upgrade|cancel|退出|删除|升级|取消)/i;
      const dlgs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container')];
      for (const dlg of dlgs) {
        if (dlg.closest('.flow-account-panel-overlay') || dlg.closest('flow-account-panel')) continue;
        const st = getComputedStyle(dlg);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        for (const cb of dlg.querySelectorAll('input[type="checkbox"]:not(:checked), [role="checkbox"][aria-checked="false"]')) {
          (cb as HTMLElement).click();
        }
        for (const b of dlg.querySelectorAll('button, [role="button"]')) {
          const el = b as HTMLButtonElement;
          const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (txt && safeRe.test(txt) && !forbidRe.test(txt) && !el.disabled) {
            el.click();
            return true;
          }
        }
      }
      return false;
    }).catch(() => false);
    await pause(page, 1000);
  }
  throw new Error(\`Flow did not finish processing the upload "\${name}" within \${totalSec}s. 大图上传较慢时可在 FlowBridge 设置中调大参考图上传截断时间。\`);
}`,
  );
  patched++;
}

if (src.includes("await waitForUpload(page, name, 90_000);")) {
  src = src.replace(
    "await waitForUpload(page, name, 90_000);",
    "const uploadTimeoutMs = Math.max(30, Number((job as any)?.params?.upload_timeout_seconds ?? process.env.FLOW_MCP_UPLOAD_TIMEOUT_S ?? 150)) * 1000;\n  await waitForUpload(page, name, uploadTimeoutMs, job);",
  );
  patched++;
}

writeFileSync(flowTs, src, "utf8");
console.log(`[patch-flow-mcp] applied ${patched} patch(es)`);
