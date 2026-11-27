/**
 * background.js — Manifest V3 service worker
 * ------------------------------------------
 * Runs every capture mode and hands the finished PNG to editor.html.
 *
 *   visible  → chrome.tabs.captureVisibleTab
 *   area     → inject content.js overlay → user drags → capture + crop
 *   fullpage → content.js scrolls step by step → capture each viewport → stitch
 *   desktop  → open editor.html?mode=desktop, which runs chrome.desktopCapture
 *              (getUserMedia is not available inside a service worker)
 *
 * Images are passed to the editor through chrome.storage.local (the
 * "unlimitedStorage" permission lifts the 10 MB quota, which tall
 * full-page captures can exceed). Cropping and stitching use
 * OffscreenCanvas, which works in service workers.
 */

const EDITOR_PAGE = 'editor.html';
const CAPTURE_KEY_PREFIX = 'capture_';
const ANNOTATIONS_KEY_PREFIX = 'annotations_'; // + capture id, written by editor.js
const MAX_STORED_CAPTURES = 10;

// chrome.tabs.captureVisibleTab is rate-limited to 2 calls per second.
const CAPTURE_INTERVAL_MS = 550;

// Chrome's canvas limits: ~32,767 px per side and ~268 M pixels in total.
// Stay safely under them; taller pages are trimmed (the editor says so).
const MAX_CANVAS_SIDE = 32000;
const MAX_CANVAS_AREA = 250_000_000;
const MAX_FULLPAGE_STEPS = 200; // safety net against endless pages

let lastCaptureAt = 0;
let fullPageInProgress = false;

/* ------------------------------------------------------------------ */
/* Message routing                                                     */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
      await chrome.tabs.create({
        url: chrome.runtime.getURL(`${EDITOR_PAGE}?mode=desktop&from=${tab.id}`),
        index: tab.index + 1,
        openerTabId: tab.id,
      });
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
 * Scroll the page one viewport at a time, capture each step, and draw it
 * onto one tall canvas at its real scroll offset. Drawing at the reported
 * scrollY (instead of step × viewportHeight) keeps the last, partial
 * viewport aligned correctly.
 */
async function captureFullPage(tab) {
  await injectContentScript(tab.id);

  // Hides scrollbars, disables smooth scrolling, measures the page.
  const page = await sendToTab(tab.id, { type: 'fullpage:prepare' });

  let canvas = null;
  let ctx = null;
  let scale = 1;
  let targetHeight = page.totalHeight; // CSS px we intend to capture
  let truncated = false;
  let previousScrollY = -1;

  try {
    let y = 0;
    for (let step = 0; step < MAX_FULLPAGE_STEPS; step++) {
      // From the 2nd step on, hide fixed/sticky elements so headers,
      // chat bubbles and cookie bars don't repeat in every slice.
      const { scrollY } = await sendToTab(tab.id, {
        type: 'fullpage:scroll',
        y,
        hideFixed: step > 0,
      });

      // The page refused to scroll further: we're at the real bottom.
      if (scrollY <= previousScrollY) break;
      previousScrollY = scrollY;

      const shot = await captureVisible(tab.windowId);
      const bitmap = await dataUrlToBitmap(shot);

      // Size the canvas from the first screenshot, once we know the scale.
      if (!canvas) {
        scale = bitmap.width / page.viewportWidth;
        const maxCssHeight = Math.floor(
          Math.min(MAX_CANVAS_SIDE, MAX_CANVAS_AREA / bitmap.width) / scale
        );
        truncated = page.totalHeight > maxCssHeight;
        targetHeight = Math.min(page.totalHeight, maxCssHeight);

        canvas = new OffscreenCanvas(bitmap.width, Math.round(targetHeight * scale));
        ctx = canvas.getContext('2d');
      }

      ctx.drawImage(bitmap, 0, Math.round(scrollY * scale));
      bitmap.close();

      if (scrollY + page.viewportHeight >= targetHeight) break; // covered everything
      y = scrollY + page.viewportHeight;
    }
  } finally {
    // Always put the page back the way we found it.
    await sendToTab(tab.id, { type: 'fullpage:restore' }).catch(() => {});
  }

  if (!canvas) throw new Error('Nothing was captured.');
  return { dataUrl: await canvasToDataUrl(canvas), truncated };
}

/* ------------------------------------------------------------------ */
/* Editor hand-off                                                     */
/* ------------------------------------------------------------------ */

/** Store the image and open editor.html right next to the source tab. */
async function openEditor(dataUrl, tab, { source, note } = {}) {
  const createdAt = Date.now();
  const id = `${CAPTURE_KEY_PREFIX}${createdAt}`;

  await chrome.storage.local.set({
    [id]: { dataUrl, source, note, createdAt, pageTitle: tab.title, pageUrl: tab.url },
  });
  await pruneOldCaptures();

  await chrome.tabs.create({
    url: chrome.runtime.getURL(`${EDITOR_PAGE}?id=${id}`),
    index: tab.index + 1,
    openerTabId: tab.id,
  });
}

/**
 * Keep only the most recent captures so storage doesn't grow forever.
 * Each capture may have a companion `annotations_<captureId>` entry written
 * by the editor; it is removed together with its capture.
 */
async function pruneOldCaptures() {
  // getKeys() (Chrome 130+) avoids loading every stored image into memory.
  const keys = chrome.storage.local.getKeys
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));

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
  await chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' });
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
