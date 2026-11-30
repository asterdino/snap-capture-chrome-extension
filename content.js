/**
 * content.js — injected on demand by background.js
 * ------------------------------------------------
 * Two jobs:
 *   1. Area selection: a full-screen overlay where the user drags a
 *      rectangle. The rectangle (in CSS pixels) goes back to the worker.
 *   2. Full-page helpers: prepare the page, scroll it one step at a time,
 *      and restore it afterwards.
 *
 * Everything is wrapped in an IIFE because the file may be injected more
 * than once into the same tab; top-level `const`s would otherwise throw
 * "Identifier has already been declared".
 */
(() => {
  const OVERLAY_ID = '__snap-capture-overlay__';
  const MIN_SELECTION = 5; // px — smaller drags are treated as accidental clicks

  // Replace any listener left by an earlier injection so only this copy answers.
  if (window.__snapCaptureListener) {
    try { chrome.runtime.onMessage.removeListener(window.__snapCaptureListener); } catch (_) { /* stale context */ }
  }

  /* ---------------------------------------------------------------- */
  /* Message handling                                                  */
  /* ---------------------------------------------------------------- */

  const handlers = {
    'area:start': () => { startAreaSelection(); return {}; },
    'fullpage:prepare': prepareFullPage,
    'fullpage:scroll': scrollFullPage,
    'fullpage:restore': restoreFullPage,
  };

  const listener = (message, _sender, sendResponse) => {
    const handler = handlers[message?.type];
    if (!handler) return false;

    Promise.resolve()
      .then(() => handler(message))
      .then(
        (result) => sendResponse(result ?? {}),
        (err) => sendResponse({ error: err?.message || String(err) })
      );
    return true; // async response
  };

  window.__snapCaptureListener = listener;
  chrome.runtime.onMessage.addListener(listener);

  /* ---------------------------------------------------------------- */
  /* 1. Area selection overlay                                         */
  /* ---------------------------------------------------------------- */

  let teardownOverlay = null;

  function startAreaSelection() {
    if (teardownOverlay) teardownOverlay();
    document.getElementById(OVERLAY_ID)?.remove();

    // A closed shadow root keeps the page's CSS from touching our overlay.
    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });

    root.innerHTML = `
      <style>
        .layer {
          position: fixed; inset: 0;
          cursor: crosshair; user-select: none; touch-action: none;
          font: 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
        }
        .dim { position: absolute; inset: 0; background: rgba(15, 17, 26, .45); }
        .box {
          position: absolute; display: none;
          outline: 1px solid #fff;
          /* the huge spread shadow darkens everything outside the selection */
          box-shadow: 0 0 0 1px #2A3BFF, 0 0 0 100vmax rgba(15, 17, 26, .45);
        }
        .size {
          position: absolute; display: none;
          padding: 3px 7px; border-radius: 4px;
          background: #2A3BFF; color: #fff; white-space: nowrap;
          pointer-events: none;
        }
        .hint {
          position: absolute; top: 16px; left: 50%; transform: translateX(-50%);
          padding: 8px 14px; border-radius: 999px;
          background: rgba(15, 17, 26, .88); color: #fff;
          pointer-events: none;
        }
        .layer.dragging .dim, .layer.dragging .hint { display: none; }
        .layer.dragging .box, .layer.dragging .size { display: block; }
      </style>
      <div class="layer">
        <div class="dim"></div>
        <div class="box"></div>
        <div class="size"></div>
        <div class="hint">Drag to select an area &nbsp;·&nbsp; <b>Esc</b> to cancel</div>
      </div>`;

    const layer = root.querySelector('.layer');
    const box = root.querySelector('.box');
    const sizeLabel = root.querySelector('.size');

    let start = null; // drag anchor point
    let rect = null;  // current selection { x, y, width, height }

    const draw = () => {
      Object.assign(box.style, {
        left: `${rect.x}px`, top: `${rect.y}px`,
        width: `${rect.width}px`, height: `${rect.height}px`,
      });
      sizeLabel.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
      // Put the size label above the box, or inside it near the top edge.
      const above = rect.y > 30;
      sizeLabel.style.left = `${rect.x + (above ? 0 : 6)}px`;
      sizeLabel.style.top = `${above ? rect.y - 26 : rect.y + 6}px`;
    };

    const onPointerDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      layer.setPointerCapture(e.pointerId);
      start = { x: e.clientX, y: e.clientY };
      rect = { x: start.x, y: start.y, width: 0, height: 0 };
      layer.classList.add('dragging');
      draw();
    };

    const onPointerMove = (e) => {
      if (!start) return;
      const x = clamp(e.clientX, 0, window.innerWidth);
      const y = clamp(e.clientY, 0, window.innerHeight);
      rect = {
        x: Math.min(start.x, x),
        y: Math.min(start.y, y),
        width: Math.abs(x - start.x),
        height: Math.abs(y - start.y),
      };
      draw();
    };

    const onPointerUp = () => {
      if (!start) return;
      start = null;
      if (rect.width < MIN_SELECTION || rect.height < MIN_SELECTION) {
        layer.classList.remove('dragging'); // too small: let the user try again
        return;
      }
      finish(rect);
    };

    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };

    const onContextMenu = (e) => { e.preventDefault(); cancel(); };

    layer.addEventListener('pointerdown', onPointerDown);
    layer.addEventListener('pointermove', onPointerMove);
    layer.addEventListener('pointerup', onPointerUp);
    layer.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown, true);

    teardownOverlay = () => {
      window.removeEventListener('keydown', onKeyDown, true);
      host.remove();
      teardownOverlay = null;
    };

    async function finish(selection) {
      teardownOverlay();
      // Wait until the overlay is actually gone from the screen, otherwise
      // the dark tint would end up in the screenshot.
      await nextPaint();
      await sleep(40);
      // Show any failure on the page instead of failing silently.
      try {
        const response = await chrome.runtime.sendMessage({
          type: 'area:selected', rect: selection, viewportWidth: window.innerWidth,
        });
        if (response && !response.ok) showPageToast(response.error || 'Capture failed.');
      } catch (err) {
        showPageToast(err?.message || 'Capture failed.');
      }
    }

    function cancel() {
      teardownOverlay();
      chrome.runtime.sendMessage({ type: 'area:cancelled' }).catch(() => {});
    }

    (document.body || document.documentElement).appendChild(host);
  }

  /* ---------------------------------------------------------------- */
  /* 2. Full-page helpers                                              */
  /* ---------------------------------------------------------------- */

  let saved = null;       // original scroll position and <html> style
  let hiddenEls = [];     // fixed/sticky elements we hid, with their old style
  let fixedHidden = false;

  async function prepareFullPage() {
    const html = document.documentElement;
    saved = { scrollX: window.scrollX, scrollY: window.scrollY, htmlStyle: html.getAttribute('style') };
    hiddenEls = [];
    fixedHidden = false;

    // Hide scrollbars (they'd show up in every slice) and force instant scrolling.
    html.style.setProperty('overflow', 'hidden', 'important');
    html.style.setProperty('scroll-behavior', 'auto', 'important');
    await nextPaint();

    return {
      totalHeight: Math.max(html.scrollHeight, document.body ? document.body.scrollHeight : 0),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  }

  async function scrollFullPage({ y, hideFixed }) {
    if (hideFixed && !fixedHidden) hideFixedElements();
    window.scrollTo(0, y);
    await nextPaint();
    await sleep(150); // give lazy-loaded images and scroll effects a moment
    return { scrollY: window.scrollY };
  }

  function restoreFullPage() {
    for (const { el, style } of hiddenEls) restoreStyleAttr(el, style);
    hiddenEls = [];
    fixedHidden = false;

    if (saved) {
      // Scroll back *before* restoring styles so smooth-scrolling sites don't animate.
      window.scrollTo(saved.scrollX, saved.scrollY);
      restoreStyleAttr(document.documentElement, saved.htmlStyle);
      saved = null;
    }
    return {};
  }

  /**
   * Hide position:fixed and position:sticky elements. Called after the first
   * slice, so they still appear once (at the top) in the final image.
   */
  function hideFixedElements() {
    fixedHidden = true;
    for (const el of document.querySelectorAll('body *')) {
      const { position } = getComputedStyle(el);
      if (position === 'fixed' || position === 'sticky') {
        hiddenEls.push({ el, style: el.getAttribute('style') });
        el.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Utilities                                                         */
  /* ---------------------------------------------------------------- */

  /** Small self-removing error message, isolated from page CSS. */
  function showPageToast(text) {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.textContent = `Snap Capture: ${text}`;
    box.style.cssText = 'max-width:480px;padding:10px 16px;border-radius:8px;background:#202124;color:#fff;' +
      'font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3);';
    root.appendChild(box);
    (document.body || document.documentElement).appendChild(host);
    setTimeout(() => host.remove(), 6000);
  }

  function restoreStyleAttr(el, style) {
    if (style === null) el.removeAttribute('style');
    else el.setAttribute('style', style);
  }

  /** Resolves after the browser has painted at least one new frame. */
  function nextPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }
})();
