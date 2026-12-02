/**
 * popup.js
 * --------
 * Three views in one popup:
 *   main       – screenshot buttons + "Record Video"
 *   record     – recording settings (tab/desktop, mic, tab/desktop sound, countdown)
 *   recording  – shown while a recording is running: timer, Pause, Stop
 *
 * The popup only *asks* for work. Screenshots run in background.js; a
 * recording runs in its own small recorder window (recorder.html), so it
 * keeps going after this popup closes.
 */

const RECORD_PREFS_KEY = 'record_prefs';
const RECORDING_STATE_KEY = 'recording'; // in chrome.storage.session, written by recorder.js
const DEFAULT_RECORD_PREFS = { source: 'tab', mic: false, systemAudio: true, countdown: true };

// Pages where Chrome refuses to inject scripts or capture the tab.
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
// Modes that must script the page (area overlay, full-page renderer): not allowed on protected pages.
const NEEDS_PAGE_ACCESS = new Set(['area', 'fullpage']);

const BUSY_LABELS = {
  visible: 'Capturing visible page…',
  area: 'Preparing selection…',
  fullpage: 'Capturing full page — loading images, please wait…',
  desktop: 'Opening screen picker…',
};

const $ = (id) => document.getElementById(id);
const views = { main: $('view-main'), record: $('view-record'), recording: $('view-recording') };
const statusEl = $('status');
const recordStatusEl = $('record-status');
const captureButtons = [...document.querySelectorAll('[data-mode]')];
const sourceInputs = [...document.querySelectorAll('input[name="source"]')];

let activeTab = null;
let restricted = false;
let currentView = 'main';
let liveTimer = null;

init();

async function init() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // activeTab grants us the URL after the toolbar click. If it is missing we
  // simply let the capture try and report any error.
  const url = activeTab?.url || '';
  restricted = url !== '' && RESTRICTED_URLS.some((re) => re.test(url));

  wireMainView();
  wireRecordView();
  wireRecordingView();

  // A recording already running? Show its controls instead of the menu.
  const state = await getLiveRecording();
  if (state) showRecordingView(state);
  else showView('main');

  document.addEventListener('keydown', onKeyDown);
}

function showView(name) {
  currentView = name;
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  const first = views[name].querySelector('button:not(:disabled), input:not(:disabled)');
  first?.focus();
}

function onKeyDown(event) {
  if (currentView !== 'main') return;
  const n = Number(event.key);
  if (n >= 1 && n <= 4) {
    const btn = captureButtons[n - 1];
    if (btn && !btn.disabled) btn.click();
  } else if (n === 5) {
    $('open-record').click();
  }
}

/* ================================================================== */
/* Main view: screenshots                                              */
/* ================================================================== */

function wireMainView() {
  for (const btn of captureButtons) {
    if (restricted && NEEDS_PAGE_ACCESS.has(btn.dataset.mode)) {
      btn.disabled = true;
      btn.title = 'Chrome does not allow extensions to run on this page.';
    }
    btn.addEventListener('click', () => capture(btn.dataset.mode));
  }
  if (restricted) {
    setStatus(statusEl, 'Selected Area and Full Page are unavailable on this protected page.');
  }
  $('open-record').addEventListener('click', openRecordView);
}

/**
 * Ask the background worker to run a capture.
 * - visible / fullpage: the worker replies when the editor tab has opened.
 * - area: the worker replies once the selection overlay is on the page.
 * - desktop: the worker opens the editor tab, which shows the screen picker.
 */
async function capture(mode) {
  setBusy(captureButtons, true);
  setStatus(statusEl, BUSY_LABELS[mode]);

  try {
    const response = await chrome.runtime.sendMessage({ type: 'capture', mode, tab: tabInfo() });
    if (!response?.ok) throw new Error(response?.error || 'Capture failed.');
    window.close();
  } catch (err) {
    setStatus(statusEl, err.message, true);
    setBusy(captureButtons, false);
  }
}

/* ================================================================== */
/* Record settings view                                                */
/* ================================================================== */

function wireRecordView() {
  $('back-btn').addEventListener('click', () => showView('main'));
  for (const input of sourceInputs) input.addEventListener('change', updateSoundLabel);
  $('start-btn').addEventListener('click', startRecording);
}

async function openRecordView() {
  const { [RECORD_PREFS_KEY]: saved } = await chrome.storage.local.get(RECORD_PREFS_KEY);
  const prefs = { ...DEFAULT_RECORD_PREFS, ...saved };

  // Chrome can't capture protected pages (chrome://, Web Store…): desktop only.
  const tabInput = sourceInputs.find((i) => i.value === 'tab');
  tabInput.disabled = restricted;
  if (restricted) prefs.source = 'desktop';

  for (const input of sourceInputs) input.checked = input.value === prefs.source;
  $('opt-mic').checked = prefs.mic;
  $('opt-sys').checked = prefs.systemAudio;
  $('opt-countdown').checked = prefs.countdown;
  updateSoundLabel();

  setStatus(recordStatusEl, restricted ? 'Tab recording isn’t allowed on this page, so Desktop is selected.' : '');
  showView('record');
}

/** "Record tab sound" becomes "Record desktop sound" when Desktop is selected. */
function updateSoundLabel() {
  const desktop = selectedSource() === 'desktop';
  $('sys-title').textContent = desktop ? 'Record desktop sound' : 'Record tab sound';
  $('sys-desc').textContent = desktop
    ? 'System audio — also tick “Share audio” in the picker'
    : 'Audio playing in this tab';
}

function selectedSource() {
  return sourceInputs.find((i) => i.checked)?.value || 'tab';
}

async function startRecording() {
  const options = {
    source: selectedSource(),
    mic: $('opt-mic').checked,
    systemAudio: $('opt-sys').checked,
    countdown: $('opt-countdown').checked,
  };
  chrome.storage.local.set({ [RECORD_PREFS_KEY]: options }).catch(() => {});

  const startBtn = $('start-btn');
  startBtn.disabled = true;
  setStatus(recordStatusEl, 'Starting…');

  try {
    const response = await chrome.runtime.sendMessage({ type: 'record:start', options, tab: tabInfo() });
    if (!response?.ok) throw new Error(response?.error || 'Could not start recording.');
    window.close();
  } catch (err) {
    setStatus(recordStatusEl, err.message, true);
    startBtn.disabled = false;
  }
}

/* ================================================================== */
/* Recording-in-progress view                                          */
/* ================================================================== */

function wireRecordingView() {
  $('stop-btn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'record:stop' }).catch(() => {});
    window.close();
  });
  $('pause-btn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'record:pause' }).catch(() => {});
  });

  // The recorder window updates the shared state; mirror it live.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[RECORDING_STATE_KEY]) return;
    const state = changes[RECORDING_STATE_KEY].newValue;
    if (state?.phase === 'recording') showRecordingView(state);
    else if (currentView === 'recording') window.close(); // recording finished
  });
}

function showRecordingView(state) {
  const paused = Boolean(state.pausedAt);
  $('live').classList.toggle('paused', paused);
  $('live-label').textContent = paused
    ? 'Paused'
    : state.source === 'desktop' ? 'Recording desktop' : 'Recording tab';
  $('pause-btn').textContent = paused ? 'Resume' : 'Pause';

  const tick = () => { $('live-timer').textContent = formatDuration(elapsedMs(state)); };
  tick();
  clearInterval(liveTimer);
  liveTimer = setInterval(tick, 500); // only runs while the popup is open

  if (currentView !== 'recording') showView('recording');
}

/** Current recording, or null. Clears stale state left by a closed recorder window. */
async function getLiveRecording() {
  const { [RECORDING_STATE_KEY]: state } = await chrome.storage.session.get(RECORDING_STATE_KEY);
  if (state?.phase !== 'recording') return null;
  const alive = await chrome.windows.get(state.windowId).then(() => true, () => false);
  if (!alive) {
    await chrome.storage.session.remove(RECORDING_STATE_KEY);
    return null;
  }
  return state;
}

function elapsedMs(state) {
  const end = state.pausedAt || Date.now();
  return Math.max(0, end - state.startedAt - (state.pausedMs || 0));
}

/* ================================================================== */
/* Helpers                                                             */
/* ================================================================== */

function tabInfo() {
  return activeTab && {
    id: activeTab.id,
    windowId: activeTab.windowId,
    index: activeTab.index,
    title: activeTab.title,
    url: activeTab.url,
  };
}

function setBusy(buttons, busy) {
  for (const btn of buttons) {
    if (busy) {
      btn.dataset.wasDisabled = btn.disabled;
      btn.disabled = true;
    } else {
      btn.disabled = btn.dataset.wasDisabled === 'true';
    }
  }
}

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
