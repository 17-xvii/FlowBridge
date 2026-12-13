// 自动为拉取的上游 GTAI-1/flow-mcp 源码注入 FlowBridge 专属优化补丁：
// 1. typePrompt 使用 insertText 100% 保留原始半角 @ 等正则符号，不触发 Flow 资源搜索弹窗
// 2. waitForUpload 在等待上传时自动检测并点击首次传图版权确认框（Rights to use this image -> I agree）
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const flowTs = join(resolve(__dirname, ".."), "runtime", "flow-mcp", "src", "flow.ts");

if (!existsSync(flowTs)) {
  console.log("[patch-flow-mcp] src/flow.ts not found, skip.");
  process.exit(0);
}

let src = readFileSync(flowTs, "utf8");
let patched = 0;

const oldType = 'await page.keyboard.type(prompt.replace(/\\s*\\n+\\s*/g, " ").trim(), { delay: 8 });';
const newType = 'await page.keyboard.insertText(prompt.replace(/\\s*\\n+\\s*/g, " ").trim());';
if (src.includes(oldType)) {
  src = src.replace(oldType, newType);
  patched++;
}

const waitRe = /async function waitForUpload\(page: Page, name: string, timeoutMs: number\) \{[\s\S]*?\n\}/;
if (waitRe.test(src) && !src.includes("FlowBridge patch: auto-accepts")) {
  src = src.replace(
    waitRe,
    `// FlowBridge patch: auto-accepts Flow's first-time "Rights to use this image" ("I agree") modal during upload wait.
async function waitForUpload(page: Page, name: string, timeoutMs: number) {
  const tile = page.locator(\`flow-grid-tile-container[aria-label="\${name.replace(/"/g, '\\\\"')}"]:has([data-media-id])\`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await tile.first().count().catch(() => 0)) > 0) {
      await pause(page, 1000);
      return;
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
  throw new Error(\`Flow did not finish processing the upload "\${name}" within \${Math.round(timeoutMs / 1000)}s. 请检查独立 Flow 浏览器是否弹出首次传图版权确认框（Rights to use this image）并点击 I agree。\`);
}`,
  );
  patched++;
}

writeFileSync(flowTs, src, "utf8");
console.log(`[patch-flow-mcp] applied ${patched} patch(es) to ${flowTs}`);
