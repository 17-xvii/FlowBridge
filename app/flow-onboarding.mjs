// Google Flow 首次使用协议 / 欢迎引导 / 传图版权弹窗 自动检测与安全清理模块
// 全程仅走本机 CDP，绝不触碰账号登出、删除、付费升级等敏感按钮

const SAFE_ACCEPT_RE_SRC =
  "^(i\\s+agree|agree|accept|accept\\s+all|continue|get\\s+started|got\\s+it|ok|okay|done|next|skip|dismiss|understand|understood|confirm|start\\s+creating|let'?s\\s+go|我同意|同意|接受|全部接受|继续|开始使用|开始创作|知道了|我知道了|好|好的|确定|确认|完成|下一步|跳过)$";

const FORBIDDEN_BTN_RE_SRC =
  "(sign\\s*out|log\\s*out|delete|remove|trash|upgrade|subscribe|billing|payment|buy|manage\\s+subscription|switch\\s+account|退出|登出|注销|删除|移除|升级|订阅|付款|购买|切换账号)";

async function withFlowPageCdp(cdpPort, fn) {
  const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!listRes.ok) throw new Error("独立 Flow 浏览器 CDP 端口未响应");
  const list = await listRes.json();
  const page = list.find((t) => t.type === "page" && /flow\.google\.com|labs\.google/i.test(t.url));
  if (!page?.webSocketDebuggerUrl) throw new Error("未找到 Google Flow 标签页");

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

  try {
    return await fn({ page, send });
  } finally {
    ws.close();
  }
}

const SCAN_DIALOGS_JS = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 30;
  };
  const candidates = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .mdc-dialog--open')];
  const dialogs = [];
  for (const el of candidates) {
    if (!isVisible(el)) continue;
    // 严格跳过账号详情卡与正常生成设置/提示气泡，不误判
    if (el.closest('.flow-account-panel-overlay') || el.closest('flow-account-panel')) continue;
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (/^Account settings$/i.test(aria)) continue;
    if (el.querySelector('.credit-cost-label')) continue;
    const txt = (el.innerText || '').trim();
    if (!txt) continue;
    const lines = txt.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
    const title = (el.querySelector('h1,h2,h3,[mat-dialog-title]')?.innerText || lines[0] || aria || '未命名弹窗').trim().slice(0, 80);
    const buttons = [...el.querySelectorAll('button, [role="button"]')]
      .filter(isVisible)
      .map(b => ({
        text: (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
        disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true'),
      }))
      .filter(b => b.text);
    dialogs.push({
      title,
      preview: lines.slice(0, 3).join(' · ').slice(0, 140),
      buttons,
    });
  }
  return JSON.stringify(dialogs);
})()`;

/**
 * 只读扫描当前 Google Flow 页面上是否存在未关闭的协议/欢迎/引导弹窗
 */
export async function inspectFlowDialogsViaCdp(cdpPort = 9333) {
  try {
    return await withFlowPageCdp(cdpPort, async ({ page, send }) => {
      const res = await send("Runtime.evaluate", { expression: SCAN_DIALOGS_JS, returnByValue: true });
      const dialogs = JSON.parse(res?.result?.value || "[]");
      return {
        checked: true,
        url: page.url,
        hasBlockingDialog: dialogs.length > 0,
        dialogs,
      };
    });
  } catch {
    return { checked: false, url: "", hasBlockingDialog: false, dialogs: [] };
  }
}

/**
 * 自动检测并安全点击 Google Flow 上的协议 / 欢迎 / 引导 / 版权确认弹窗。
 * 若遇到无法自动安全确认的弹窗，如实返回 remaining 列表，交由上层置顶浏览器并提醒用户手动点击。
 */
export async function resolveFlowDialogsViaCdp(cdpPort = 9333) {
  return await withFlowPageCdp(cdpPort, async ({ page, send }) => {
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    const dismissed = [];

    try {
      for (let round = 0; round < 6; round++) {
        const stepRes = await send("Runtime.evaluate", {
          expression: `(() => {
            const safeRe = new RegExp(${JSON.stringify(SAFE_ACCEPT_RE_SRC)}, 'i');
            const forbidRe = new RegExp(${JSON.stringify(FORBIDDEN_BTN_RE_SRC)}, 'i');
            const isVisible = (el) => {
              if (!el) return false;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width > 20 && r.height > 16;
            };
            const candidates = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .mdc-dialog--open')];
            for (const dlg of candidates) {
              if (!isVisible(dlg)) continue;
              if (dlg.closest('.flow-account-panel-overlay') || dlg.closest('flow-account-panel')) continue;
              if (/^Account settings$/i.test((dlg.getAttribute('aria-label') || '').trim())) continue;
              if (dlg.querySelector('.credit-cost-label')) continue;

              // 1. 先勾选弹窗内未选中的必选条款复选框（若存在）
              const checkboxes = [...dlg.querySelectorAll('input[type="checkbox"]:not(:checked), [role="checkbox"][aria-checked="false"]')];
              let checkedAny = false;
              for (const cb of checkboxes) {
                if (isVisible(cb) || cb.tagName === 'INPUT') {
                  cb.click();
                  checkedAny = true;
                }
              }

              // 2. 在严格白名单内寻找同意/继续/确认按钮
              const btns = [...dlg.querySelectorAll('button, [role="button"]')].filter(isVisible);
              for (const btn of btns) {
                const label = (btn.innerText || btn.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                if (!label) continue;
                if (forbidRe.test(label)) continue;
                if (safeRe.test(label) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
                  const title = (dlg.querySelector('h1,h2,h3,[mat-dialog-title]')?.innerText || (dlg.innerText||'').split(/\\r?\\n/)[0] || '协议弹窗').trim().slice(0, 60);
                  btn.click();
                  return JSON.stringify({ clicked: true, title, button: label, checkedAny });
                }
              }
              if (checkedAny) {
                return JSON.stringify({ clicked: false, checkedOnly: true });
              }
            }
            return JSON.stringify({ clicked: false });
          })()`,
          returnByValue: true,
        });

        const action = JSON.parse(stepRes?.result?.value || "{}");
        if (action.clicked) {
          dismissed.push({ title: action.title, button: action.button });
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        if (action.checkedOnly) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        break;
      }

      // 复检页面是否还有剩余无法自动点掉的阻挡弹窗
      const afterRes = await send("Runtime.evaluate", { expression: SCAN_DIALOGS_JS, returnByValue: true });
      const remaining = JSON.parse(afterRes?.result?.value || "[]");
      const isAbout = /\/about\b|accounts\.google\.com/i.test(page.url);
      const inProject = /\/project\//i.test(page.url);

      return {
        ok: true,
        url: page.url,
        signedIn: !isAbout,
        inProject,
        clean: remaining.length === 0,
        dismissed,
        remaining,
      };
    } finally {
      await send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    }
  });
}
