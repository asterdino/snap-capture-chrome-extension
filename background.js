/**
 * background.js — Manifest V3 service worker
 * ------------------------------------------
 * Runs every capture mode and hands the finished PNG to editor.html.
 *
 *   visible  → chrome.tabs.captureVisibleTab
 *   area     → inject content.js overlay → user drags → capture + crop
 *   fullpage → chrome.debugger renders the whole page in one pass (no scrolling)
 *   desktop  → open editor.html?mode=desktop, which runs chrome.desktopCapture
 *              (getUserMedia is not available inside a service worker)
 *
 * It also starts video recordings by opening recorder.html (see startRecording).
 *
 * Images are passed to the editor through chrome.storage.local (the
 * "unlimitedStorage" permission lifts the 10 MB quota, which tall
 * full-page captures can exceed). Cropping and stitching use
 * OffscreenCanvas, which works in service workers.
 */

const EDITOR_PAGE = 'editor.html';
const CAPTURE_KEY_PREFIX = 'capture_';
const ANNOTATIONS_KEY_PREFIX = 'annotations_'; // + capture id, written by editor.js
const INCOGNITO_SUFFIX = '_i'; // marks captures taken in incognito (see newCaptureId)
const MAX_STORED_CAPTURES = 10;

// chrome.tabs.captureVisibleTab is rate-limited to 2 calls per second.
const CAPTURE_INTERVAL_MS = 550;

// Chrome's canvas limits: ~32,767 px per side and ~268 M pixels in total.
// Stay safely under them; taller pages are trimmed (the editor says so).
const MAX_CANVAS_SIDE = 32000;
const MAX_CANVAS_AREA = 250_000_000;
// Full page renders in pieces of at most this many device pixels tall
// (stays under GPU texture limits); see renderPage.
const MAX_RENDER_PIECE_PX = 8000;

// Recorder window sizes (see startRecording).
const COMPACT_SIZE = { width: 360, height: 250 };
const PICKER_SIZE = { width: 860, height: 640 };

let lastCaptureAt = 0;
let fullPageInProgress = false;

/* ------------------------------------------------------------------ */
/* Incognito                                                           */
/* ------------------------------------------------------------------ */
// The manifest uses "incognito": "split", so incognito windows get their own
// copy of this worker and the editor opens inside the incognito window.
// Incognito captures shouldn't outlive the session, so they're wiped:
//   - by the incognito copy, when the last incognito window closes
//   - by the regular copy at browser start-up, as a fallback
// Both are event listeners only: nothing runs until the event fires.

if (chrome.extension.inIncognitoContext) {
  chrome.windows.onRemoved.addListener(async () => {
    const windows = await chrome.windows.getAll();
    if (!windows.some((w) => w.incognito)) await removeIncognitoCaptures();
  });
} else {
  chrome.runtime.onStartup.addListener(removeIncognitoCaptures);
}

async function removeIncognitoCaptures() {
  const keys = await getStorageKeys();
  const ids = keys.filter((k) => k.startsWith(CAPTURE_KEY_PREFIX) && k.endsWith(INCOGNITO_SUFFIX));
  if (ids.length) {
    await chrome.storage.local.remove(ids.flatMap((id) => [id, ANNOTATIONS_KEY_PREFIX + id]));
  }
}

/* ------------------------------------------------------------------ */
/* Message routing                                                     */
/* ------------------------------------------------------------------ */

// Messages this worker answers. Others (record:stop / record:pause) are for
// the recorder window, so we must not reply to them.
const BACKGROUND_MESSAGES = new Set(['capture', 'area:selected', 'area:cancelled', 'record:start']);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!BACKGROUND_MESSAGES.has(message?.type)) return false;
  handleMessage(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => {
      console.error('[Snap Capture]', err);
      sendResponse({ ok: false, error: err?.message || String(err) });
    });
  return true; // keep the channel open for the async response
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case 'capture':        // from popup.js
      return startCapture(message.mode, message.tab);
    case 'area:selected':  // from content.js once the user finishes dragging
      return finishAreaCapture(sender.tab, message);
    case 'area:cancelled': // from content.js on Esc / right-click
      return {};
    case 'record:start':   // from popup.js
      return startRecording(message.options, message.tab);
    default:
      throw new Error(`Unknown message type: ${message?.type}`);
  }
}

async function startCapture(mode, tab) {
  if (!tab?.id) throw new Error('No active tab found.');

  switch (mode) {
    case 'visible': {
      const dataUrl = await captureVisible(tab.windowId);
      await openEditor(dataUrl, tab, { source: 'Visible page' });
      return {};
    }

    case 'area':
      await injectContentScript(tab.id);
      await sendToTab(tab.id, { type: 'area:start' });
      return {}; // the result arrives later as an 'area:selected' message

    case 'fullpage': {
      if (fullPageInProgress) throw new Error('A full-page capture is already running.');
      fullPageInProgress = true;
      try {
        const { dataUrl, truncated } = await withBadge(() => captureFullPage(tab));
        await openEditor(dataUrl, tab, {
          source: 'Full page',
          note: truncated
            ? 'This page is taller than Chrome’s canvas limit, so the bottom was trimmed.'
            : undefined,
        });
      } finally {
        fullPageInProgress = false;
      }
      return {};
    }

    case 'desktop':
      // The editor page shows the picker and grabs a frame itself.
      // `from` lets it bring the user's tab back to the front while capturing.
      await openTabNextTo(tab, chrome.runtime.getURL(`${EDITOR_PAGE}?mode=desktop&from=${tab.id}`));
      return {};

    default:
      throw new Error(`Unknown capture mode: ${mode}`);
  }
}

/* ------------------------------------------------------------------ */
/* Capture modes                                                       */
/* ------------------------------------------------------------------ */

/** Capture the visible part of the active tab, respecting the rate limit. */
async function captureVisible(windowId) {
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCaptureAt = Date.now();

  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (err) {
    // If we still hit the quota (e.g. two captures back to back), retry once.
    if (String(err?.message).includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
      await sleep(1000);
      lastCaptureAt = Date.now();
      return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    }
    throw new Error(`Chrome couldn't capture this tab: ${err.message}`);
  }
}

/**
 * Crop a fresh viewport capture to the rectangle the user dragged.
 * `rect` and `viewportWidth` are in CSS pixels; the screenshot is in device
 * pixels, so we scale by (image width / viewport width). That ratio also
 * accounts for page zoom and high-DPI screens.
 */
async function finishAreaCapture(tab, { rect, viewportWidth }) {
  if (!tab) throw new Error('Selection came from an unknown tab.');

  const shot = await captureVisible(tab.windowId);
  const bitmap = await dataUrlToBitmap(shot);

  try {
    const scale = bitmap.width / viewportWidth;
    const sx = clamp(Math.round(rect.x * scale), 0, bitmap.width - 1);
    const sy = clamp(Math.round(rect.y * scale), 0, bitmap.height - 1);
    const sw = clamp(Math.round(rect.width * scale), 1, bitmap.width - sx);
    const sh = clamp(Math.round(rect.height * scale), 1, bitmap.height - sy);

    const canvas = new OffscreenCanvas(sw, sh);
    canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);

    const dataUrl = await canvasToDataUrl(canvas);
    await openEditor(dataUrl, tab, { source: 'Selected area' });
  } finally {
    bitmap.close();
  }
  return {};
}

/**
 * Full page in ONE pass, like Firefox's built-in screenshot.
 *
 * Instead of scrolling and stitching viewport shots (which breaks whenever
 * the page reacts to scrolling: sticky headers, smooth scrolling, layout
 * shifts), we ask Chrome to render the whole page at once through the
 * DevTools protocol (chrome.debugger → Page.captureScreenshot with
 * captureBeyondViewport). The page is frozen in one state for the shot.
 *
 * Steps:
 *   1. attach the debugger (Chrome shows "…started debugging this browser")
 *   2. prepare the page: load lazy images, skim down once for script-loaded
 *      content, wait until every image is decoded, return to the top
 *   3. measure the page and render it; very tall pages are rendered in a few
 *      clipped pieces (GPU texture limits) of the same frozen layout
 *   4. put the scroll position back and detach
 *
 * The debugger is attached only for these few seconds.
 */
async function captureFullPage(tab) {
  const target = { tabId: tab.id };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    throw new Error(
      `Couldn't start the full-page renderer on this tab (${err.message}). ` +
      'If DevTools or another extension is debugging it, close that and try again.'
    );
  }

  const cdp = (method, params = {}) => chrome.debugger.sendCommand(target, method, params);
  const runInPage = async (fn, arg) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression: `(${fn})(${JSON.stringify(arg ?? null)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };

  let prepared = null;
  try {
    await sleep(300); // the "debugging" bar just appeared and resized the tab; let it settle
    prepared = await runInPage(pagePrepareForCapture);

    const { cssContentSize, cssLayoutViewport } = await cdp('Page.getLayoutMetrics');
    const width = Math.ceil(cssLayoutViewport.clientWidth);
    const fullHeight = Math.ceil(cssContentSize.height);
    return await renderPage(cdp, width, fullHeight, prepared.dpr);
  } finally {
    // Always put the page back and let go of the tab.
    if (prepared) await runInPage(pageRestoreAfterCapture, prepared.start).catch(() => {});
    await chrome.debugger.detach(target).catch(() => {});
  }
}

/**
 * Render [0, height) of the page. One screenshot when it fits, otherwise
 * clipped pieces stitched onto one canvas (all from the same frozen layout,
 * so there are no seams from scrolling).
 */
async function renderPage(cdp, width, fullHeight, dpr) {
  const maxCssHeight = Math.floor(Math.min(MAX_CANVAS_SIDE, MAX_CANVAS_AREA / (width * dpr)) / dpr);
  const height = Math.min(fullHeight, maxCssHeight);
  const truncated = fullHeight > maxCssHeight;
  const pieceHeight = Math.floor(MAX_RENDER_PIECE_PX / dpr); // CSS px per piece

  const shoot = async (y, h) => {
    const { data } = await cdp('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
      clip: { x: 0, y, width, height: h, scale: 1 },
    });
    return `data:image/png;base64,${data}`;
  };

  if (height <= pieceHeight) return { dataUrl: await shoot(0, height), truncated };

  let canvas = null;
  let ctx = null;
  for (let y = 0; y < height; y += pieceHeight) {
    const bitmap = await dataUrlToBitmap(await shoot(y, Math.min(pieceHeight, height - y)));
    const scale = bitmap.width / width; // actual output scale (device pixels per CSS px)
    if (!canvas) {
      canvas = new OffscreenCanvas(bitmap.width, Math.round(height * scale));
      ctx = canvas.getContext('2d');
    }
    ctx.drawImage(bitmap, 0, Math.round(y * scale));
    bitmap.close();
  }
  return { dataUrl: await canvasToDataUrl(canvas), truncated };
}

/*
 * The two functions below run INSIDE the page (via Runtime.evaluate), so
 * they must be self-contained: no references to anything in this file.
 */

/** Get the page ready for a one-pass render. Returns the original scroll and DPR. */
async function pagePrepareForCapture() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jump = (y) => window.scrollTo({ left: 0, top: y, behavior: 'instant' }); // ignores smooth scrolling
  const pageHeight = () => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const start = { x: window.scrollX, y: window.scrollY };

  // Draw sections that would otherwise be skipped while off-screen.
  const style = document.createElement('style');
  style.id = '__snap-capture-render-all__';
  style.textContent = '* { content-visibility: visible !important; }';
  document.documentElement.appendChild(style);

  // Native lazy images: load now. Sync decoding: never paint a half-ready image.
  for (const img of document.images) {
    if (img.loading === 'lazy') img.loading = 'eager';
    img.decoding = 'sync';
  }

  // One quick pass down the page for script-driven lazy loading and
  // "reveal on scroll" effects (capped at ~3 s).
  const t0 = Date.now();
  for (let y = 0; y < pageHeight() && Date.now() - t0 < 3000; y += window.innerHeight) {
    jump(y);
    await sleep(80);
  }
  jump(pageHeight());

  // Wait for images to finish downloading (max 5 s), then decoding (max 3 s):
  // a downloaded-but-undecoded image renders blank.
  const pending = [...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => {
    i.addEventListener('load', r, { once: true });
    i.addEventListener('error', r, { once: true });
  }));
  await Promise.race([Promise.all(pending), sleep(5000)]);
  await Promise.race([Promise.all([...document.images].map((i) => i.decode().catch(() => {}))), sleep(3000)]);

  // Render from the top, so sticky/fixed elements sit where they do at the top.
  jump(0);
  await sleep(400);
  return { start, dpr: window.devicePixelRatio || 1 };
}

/** Undo pagePrepareForCapture's style and scroll back to where the user was. */
function pageRestoreAfterCapture(start) {
  document.getElementById('__snap-capture-render-all__')?.remove();
  if (start) window.scrollTo({ left: start.x, top: start.y, behavior: 'instant' });
}

/* ------------------------------------------------------------------ */
/* Video recording                                                     */
/* ------------------------------------------------------------------ */

/**
 * Open the small recorder window (recorder.html), which does the actual
 * capturing and encoding. Nothing runs here during a recording, and the
 * window only exists while recording, so the extension costs nothing idle.
 *
 * For tab recording, the tabCapture stream ID must be requested here, while
 * the toolbar click's activeTab grant is fresh. Without a consumerTabId the
 * ID is usable by any page of this extension, i.e. the recorder window.
 */
async function startRecording(options, tab) {
  if (!tab?.id) throw new Error('No active tab found.');

  const { recording } = await chrome.storage.session.get('recording');
  if (recording) {
    const alive = await chrome.windows.get(recording.windowId).then(() => true, () => false);
    if (alive) throw new Error('A recording is already in progress.');
    await chrome.storage.session.remove('recording');
  }

  const params = new URLSearchParams({
    source: options.source,
    mic: options.mic ? '1' : '0',
    sys: options.systemAudio ? '1' : '0',
    countdown: options.countdown ? '1' : '0',
    tabId: String(tab.id),
    windowId: String(tab.windowId),
  });

  if (options.source === 'tab') {
    try {
      params.set('streamId', await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }));
    } catch (err) {
      throw new Error(`Can't record this tab: ${err.message}`);
    }
  }

  // Desktop mode shows Chrome's screen picker *inside* the recorder window,
  // so it opens large and centred (a small window leaves no room for the
  // screen/window thumbnails). recorder.js shrinks it after you pick.
  // Tab mode opens compact, near the top-right of the browser window.
  const desktop = options.source === 'desktop';
  const width = desktop ? PICKER_SIZE.width : COMPACT_SIZE.width;
  const height = desktop ? PICKER_SIZE.height : COMPACT_SIZE.height;
  const placement = await chrome.windows.get(tab.windowId)
    .then((w) => desktop
      ? {
          left: Math.max(0, Math.round(w.left + (w.width - width) / 2)),
          top: Math.max(0, Math.round(w.top + (w.height - height) / 2)),
        }
      : { left: Math.max(0, w.left + w.width - width - 24), top: w.top + 90 })
    .catch(() => ({}));

  await chrome.windows.create({
    url: chrome.runtime.getURL(`recorder.html?${params}`),
    type: 'popup',
    width,
    height,
    focused: true,
    ...placement,
  });
  return {};
}

/* ------------------------------------------------------------------ */
/* Editor hand-off                                                     */
/* ------------------------------------------------------------------ */

/** Store the image and open editor.html right next to the source tab. */
async function openEditor(dataUrl, tab, { source, note } = {}) {
  const createdAt = Date.now();
  const id = newCaptureId(createdAt);

  await chrome.storage.local.set({
    [id]: { dataUrl, source, note, createdAt, pageTitle: tab.title, pageUrl: tab.url },
  });
  await pruneOldCaptures();

  await openTabNextTo(tab, chrome.runtime.getURL(`${EDITOR_PAGE}?id=${id}`));
}

/**
 * Open an extension page right after the source tab. If Chrome refuses that
 * placement (e.g. the source tab is in a window the page can't open in),
 * fall back to a plain new tab instead of failing the whole capture.
 */
async function openTabNextTo(tab, url) {
  try {
    await chrome.tabs.create({ url, index: tab.index + 1, openerTabId: tab.id });
  } catch (err) {
    console.warn('[Snap Capture] opening next to source tab failed, using a plain tab:', err);
    await chrome.tabs.create({ url });
  }
}

/**
 * Storage key for a new capture. Captures taken in incognito get an "_i"
 * suffix so they can be wiped when the incognito session ends. The
 * timestamp stays first, so keys still sort oldest → newest.
 */
function newCaptureId(timestamp = Date.now()) {
  return `${CAPTURE_KEY_PREFIX}${timestamp}${chrome.extension.inIncognitoContext ? INCOGNITO_SUFFIX : ''}`;
}

async function getStorageKeys() {
  // getKeys() (Chrome 130+) avoids loading every stored image into memory.
  return chrome.storage.local.getKeys
    ? chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
}

/**
 * Keep only the most recent captures so storage doesn't grow forever.
 * Each capture may have a companion `annotations_<captureId>` entry written
 * by the editor; it is removed together with its capture.
 */
async function pruneOldCaptures() {
  const keys = await getStorageKeys();

  const captureKeys = keys.filter((k) => k.startsWith(CAPTURE_KEY_PREFIX)).sort();
  const kept = new Set(captureKeys.slice(-MAX_STORED_CAPTURES));

  const stale = keys.filter((k) =>
    (k.startsWith(CAPTURE_KEY_PREFIX) && !kept.has(k)) ||
    (k.startsWith(ANNOTATIONS_KEY_PREFIX) && !kept.has(k.slice(ANNOTATIONS_KEY_PREFIX.length)))
  );
  if (stale.length) await chrome.storage.local.remove(stale);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (err) {
    throw new Error(
      `Can't access this page. Chrome blocks extensions on chrome:// pages, ` +
      `the Web Store, and some other protected pages. (${err.message})`
    );
  }
}

/** Send a message to content.js and turn `{ error }` replies into exceptions. */
async function sendToTab(tabId, message) {
  const response = await chrome.tabs.sendMessage(tabId, message);
  if (response?.error) throw new Error(response.error);
  return response;
}

/** Show a "…" badge on the toolbar icon while a long capture runs. */
async function withBadge(task) {
  await chrome.action.setBadgeBackgroundColor({ color: '#2A3BFF' });
  await chrome.action.setBadgeText({ text: '…' });
  try {
    return await task();
  } finally {
    await chrome.action.setBadgeText({ text: '' });
  }
}

async function dataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

async function canvasToDataUrl(canvas) {
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return blobToDataUrl(blob);
}

/** Base64-encode a Blob in chunks (String.fromCharCode can't take huge arrays). */
async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
