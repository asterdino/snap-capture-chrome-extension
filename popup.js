/**
 * popup.js
 * --------
 * Wires the four capture buttons to the background service worker.
 *
 * The popup only *asks* for a capture; all the real work happens in
 * background.js so it keeps running after the popup closes.
 */

const statusEl = document.getElementById('status');
const buttons = [...document.querySelectorAll('[data-mode]')];

// Pages where Chrome refuses to inject scripts. "Selected Area" and
// "Full Page" need a content script, so they are disabled on these.
const RESTRICTED_URLS = [
  /^chrome:/i,
  /^chrome-extension:/i,
  /^chrome-search:/i,
  /^devtools:/i,
  /^edge:/i,
  /^about:/i,
  /^view-source:/i,
  /^https:\/\/chromewebstore\.google\.com/i,
  /^https:\/\/chrome\.google\.com\/webstore/i,
];
const NEEDS_CONTENT_SCRIPT = new Set(['area', 'fullpage']);

const BUSY_LABELS = {
  visible: 'Capturing visible page…',
  area: 'Preparing selection…',
  fullpage: 'Capturing full page — scrolling, please wait…',
  desktop: 'Opening screen picker…',
};

let activeTab = null;

init();

async function init() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // activeTab grants us the URL after the toolbar click. If it is somehow
  // missing we simply let the capture try and report any error.
  const url = activeTab?.url || '';
  const restricted = url !== '' && RESTRICTED_URLS.some((re) => re.test(url));

  for (const btn of buttons) {
    if (restricted && NEEDS_CONTENT_SCRIPT.has(btn.dataset.mode)) {
      btn.disabled = true;
      btn.title = 'Chrome does not allow extensions to run on this page.';
    }
    btn.addEventListener('click', () => capture(btn.dataset.mode));
  }

  if (restricted) {
    setStatus('Selected Area and Full Page are unavailable on this protected page.');
  }

  // Keyboard shortcuts: 1–4 trigger the buttons in order.
  document.addEventListener('keydown', (event) => {
    const btn = buttons[Number(event.key) - 1];
    if (btn && !btn.disabled) btn.click();
  });

  buttons.find((b) => !b.disabled)?.focus();
}

/**
 * Ask the background worker to run a capture.
 * - visible / fullpage: the worker replies when the editor tab has opened.
 * - area: the worker replies once the selection overlay is on the page,
 *   then we close the popup so the user can drag.
 * - desktop: the worker opens the editor tab, which shows the screen picker.
 */
async function capture(mode) {
  setBusy(true);
  setStatus(BUSY_LABELS[mode]);

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'capture',
      mode,
      tab: activeTab && {
        id: activeTab.id,
        windowId: activeTab.windowId,
        index: activeTab.index,
        title: activeTab.title,
        url: activeTab.url,
      },
    });

    if (!response?.ok) throw new Error(response?.error || 'Capture failed.');
    window.close();
  } catch (err) {
    setStatus(err.message, true);
    setBusy(false);
  }
}

function setBusy(busy) {
  for (const btn of buttons) {
    if (busy) {
      btn.dataset.wasDisabled = btn.disabled;
      btn.disabled = true;
    } else {
      btn.disabled = btn.dataset.wasDisabled === 'true';
    }
  }
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}
