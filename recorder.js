/**
 * recorder.js — runs in the small recorder window opened by background.js
 * ----------------------------------------------------------------------
 * This window exists only while recording (and while you review the
 * result), so the extension does nothing at all when idle.
 *
 * Flow:
 *   1. Get the video stream
 *        tab     → getUserMedia with the tabCapture stream ID from background.js
 *        desktop → chrome.desktopCapture picker, then getUserMedia
 *   2. Optionally get the microphone, and mix it with tab/desktop sound
 *      through one AudioContext so the file has a single audio track.
 *   3. Get out of the way (refocus the tab, or minimise for desktop),
 *      optional 3-2-1 countdown, then record with MediaRecorder as MP4
 *      (H.264 + AAC) at the source's full resolution, 30 fps.
 *   4. On stop: preview the video here with Save MP4 / Discard.
 *
 * Shared state for the toolbar popup (timer, pause, stop) lives in
 * chrome.storage.session under "recording".
 */

const STATE_KEY = 'recording';
const FPS = 30;

const params = new URLSearchParams(location.search);
const opts = {
  source: params.get('source') === 'desktop' ? 'desktop' : 'tab',
  mic: params.get('mic') === '1',
  systemAudio: params.get('sys') === '1',
  countdown: params.get('countdown') === '1',
  streamId: params.get('streamId'),
  sourceTabId: Number(params.get('tabId')) || null,
  sourceWindowId: Number(params.get('windowId')) || null,
};

const $ = (id) => document.getElementById(id);
const VIEWS = ['prep', 'countdown', 'recording', 'result', 'error'];

let myWindowId = null;
let streams = [];          // every MediaStream we opened, so we can stop them all
let audioCtx = null;
let recorder = null;
let chunks = [];
let format = null;         // { mimeType, ext, label }
let videoSize = null;      // { width, height }
let startedAt = 0;
let pausedMs = 0;
let pausedAt = null;
let timerId = null;
let result = null;         // { blob, url, durationMs }
let saved = false;

/* ================================================================== */
/* Wiring                                                              */
/* ================================================================== */

$('pause-btn').addEventListener('click', togglePause);
$('stop-btn').addEventListener('click', stopRecording);
$('save-btn').addEventListener('click', saveVideo);
$('discard-btn').addEventListener('click', discard);
$('close-btn').addEventListener('click', closeWindow);

// Stop / pause requests from the toolbar popup.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'record:stop') { stopRecording(); sendResponse({ ok: true }); }
  else if (message?.type === 'record:pause') { togglePause(); sendResponse({ ok: true }); }
  return false;
});

// Warn before closing the window mid-recording or with an unsaved video.
window.addEventListener('beforeunload', (event) => {
  if (isRecording() || (result && !saved)) {
    event.preventDefault();
    event.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  // Window closed anyway: release the camera/mic/screen and clear the toolbar.
  stopAllStreams();
  chrome.storage.session.remove(STATE_KEY);
  chrome.action.setBadgeText({ text: '' });
});

init();

/* ================================================================== */
/* Setup                                                               */
/* ================================================================== */

async function init() {
  try {
    myWindowId = (await chrome.windows.getCurrent()).id;

    setPrep(opts.source === 'desktop' ? 'Choose a screen or window to record…' : 'Connecting to the tab…');
    const display = await getDisplayStream();
    if (!display) return closeWindow(); // picker cancelled

    let mic = null;
    if (opts.mic) {
      setPrep('Allow microphone access if Chrome asks…');
      mic = await getMicStream();
    }

    const stream = buildRecordingStream(display, mic);
    format = pickFormat(stream.getAudioTracks().length > 0);

    // Get this window out of the way before recording starts.
    if (opts.source === 'tab' && opts.sourceWindowId) {
      await chrome.windows.update(opts.sourceWindowId, { focused: true }).catch(() => {});
    }
    if (opts.countdown) await countdown(3);
    if (opts.source === 'desktop') {
      // Minimise so the recorder doesn't appear in a full-screen recording.
      await chrome.windows.update(myWindowId, { state: 'minimized' }).catch(() => {});
      await sleep(400);
    }

    startRecorder(stream);
  } catch (err) {
    console.error('[Snap Capture recorder]', err);
    stopAllStreams();
    showError(friendlyError(err));
  }
}

/** Video (+ tab/desktop audio) stream for the chosen source. Null if cancelled. */
async function getDisplayStream() {
  if (opts.source === 'tab') {
    if (!opts.streamId) throw new Error('Missing tab stream.');
    // Cap at the monitor's resolution; the tab is captured at its own
    // pixel size within that limit (sharp, no upscaling).
    const video = {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: opts.streamId,
        maxWidth: Math.round(screen.width * devicePixelRatio),
        maxHeight: Math.round(screen.height * devicePixelRatio),
        maxFrameRate: FPS,
      },
    };
    const audio = opts.systemAudio
      ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: opts.streamId } }
      : false;
    return track(await navigator.mediaDevices.getUserMedia({ video, audio }));
  }

  // Desktop: include 'audio' so the picker offers "Share system audio".
  const sources = opts.systemAudio ? ['screen', 'window', 'audio'] : ['screen', 'window'];
  const { streamId, canAudio } = await new Promise((resolve) =>
    chrome.desktopCapture.chooseDesktopMedia(sources, (id, options) =>
      resolve({ streamId: id, canAudio: Boolean(options?.canRequestAudioTrack) }))
  );
  if (!streamId) return null;

  // The window opened large so the picker had room; back to compact controls.
  await shrinkToControls();

  if (opts.systemAudio && !canAudio) {
    addWarning('Desktop sound wasn’t shared (tick “Share system audio” in the picker; not available on macOS).');
  }

  const desktop = { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId };
  return track(await navigator.mediaDevices.getUserMedia({
    // Full native resolution of the chosen screen/window.
    video: { mandatory: { ...desktop, maxWidth: 8192, maxHeight: 8192, maxFrameRate: FPS } },
    audio: opts.systemAudio && canAudio ? { mandatory: desktop } : false,
  }));
}

async function getMicStream() {
  try {
    return track(await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }));
  } catch (err) {
    console.warn('[Snap Capture recorder] microphone unavailable:', err);
    addWarning(err.name === 'NotAllowedError'
      ? 'Microphone was blocked, so it isn’t being recorded.'
      : 'No microphone found, so it isn’t being recorded.');
    return null;
  }
}

/**
 * One video track + at most one (mixed) audio track.
 * Tab sound is captured *away* from the speakers by Chrome, so we also
 * route it back to the speakers so you can still hear the tab.
 */
function buildRecordingStream(display, mic) {
  const [videoTrack] = display.getVideoTracks();
  // Ends when the user clicks Chrome's "Stop sharing", or the tab closes.
  videoTrack.addEventListener('ended', stopRecording);

  const s = videoTrack.getSettings();
  videoSize = { width: s.width, height: s.height };

  const systemTracks = display.getAudioTracks();
  if (!systemTracks.length && !mic) return new MediaStream([videoTrack]);

  audioCtx = new AudioContext();
  audioCtx.resume().catch(() => {});
  const mix = audioCtx.createMediaStreamDestination();

  if (systemTracks.length) {
    const system = audioCtx.createMediaStreamSource(new MediaStream(systemTracks));
    system.connect(mix);
    if (opts.source === 'tab') system.connect(audioCtx.destination); // keep the tab audible
  }
  if (mic) audioCtx.createMediaStreamSource(mic).connect(mix);

  return new MediaStream([videoTrack, ...mix.stream.getAudioTracks()]);
}

/** MP4 (H.264/AAC) when this Chrome supports it, otherwise WebM. */
function pickFormat(hasAudio) {
  const audio = hasAudio ? ',mp4a.40.2' : '';
  const mp4 = [
    `video/mp4;codecs=avc1.640033${audio}`, // H.264 High, level 5.1 (up to 4K)
    `video/mp4;codecs=avc1.4d0033${audio}`,
    `video/mp4;codecs=avc1${audio}`,
    'video/mp4',
  ];
  for (const mimeType of mp4) {
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, ext: 'mp4', label: 'MP4' };
  }
  const webm = hasAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mimeType = webm.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  addWarning('This Chrome version can’t record MP4, so the video will be WebM.');
  return { mimeType, ext: 'webm', label: 'WebM' };
}

/* ================================================================== */
/* Recording                                                           */
/* ================================================================== */

function startRecorder(stream) {
  const pixels = (videoSize?.width || 1920) * (videoSize?.height || 1080);
  // ~0.12 bits per pixel per frame: crisp text, sane file size (≈7 Mbps at 1080p).
  const videoBitsPerSecond = Math.round(Math.min(40e6, Math.max(4e6, pixels * FPS * 0.12)));

  recorder = new MediaRecorder(stream, {
    mimeType: format.mimeType || undefined,
    videoBitsPerSecond,
    audioBitsPerSecond: 128_000,
  });
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.onstop = finishRecording;
  recorder.onerror = (e) => showError(`Recording failed: ${e.error?.message || 'unknown error'}`);
  recorder.start(1000); // hand over data every second

  startedAt = Date.now();
  writeState();
  setBadge('REC', '#d93025');
  $('live-label').textContent = opts.source === 'desktop' ? 'Recording desktop' : 'Recording tab';
  showView('recording');
  timerId = setInterval(renderTimer, 500);
  renderTimer();
}

function isRecording() {
  return Boolean(recorder && recorder.state !== 'inactive');
}

function togglePause() {
  if (!isRecording()) return;
  if (recorder.state === 'recording') {
    recorder.pause();
    pausedAt = Date.now();
    setBadge('❚❚', '#5f6368');
  } else {
    recorder.resume();
    pausedMs += Date.now() - pausedAt;
    pausedAt = null;
    setBadge('REC', '#d93025');
  }
  const paused = Boolean(pausedAt);
  document.body.classList.toggle('paused', paused);
  $('pause-btn').textContent = paused ? 'Resume' : 'Pause';
  $('live-label').textContent = paused ? 'Paused' : (opts.source === 'desktop' ? 'Recording desktop' : 'Recording tab');
  writeState();
  renderTimer();
}

function stopRecording() {
  if (!isRecording()) return;
  if (pausedAt) { pausedMs += Date.now() - pausedAt; pausedAt = null; }
  recorder.stop(); // → finishRecording once the last data arrives
}

async function finishRecording() {
  const durationMs = elapsedMs();
  clearInterval(timerId);
  stopAllStreams();
  chrome.storage.session.remove(STATE_KEY);
  setBadge('', null);

  const blob = new Blob(chunks, { type: recorder.mimeType || format.mimeType || 'video/mp4' });
  chunks = [];
  recorder = null;
  result = { blob, url: URL.createObjectURL(blob), durationMs };

  $('player').src = result.url;
  $('save-label').textContent = `Save ${format.label}`;
  $('result-info').textContent = [
    formatDuration(durationMs),
    videoSize?.width ? `${videoSize.width} × ${videoSize.height}` : null,
    formatBytes(blob.size),
    format.label,
  ].filter(Boolean).join('  ·  ');
  document.title = 'Recording ready · Snap Capture';
  showView('result');

  await enlargeWindow();
}

/* ================================================================== */
/* Result actions                                                      */
/* ================================================================== */

function saveVideo() {
  if (!result) return;
  const link = document.createElement('a');
  link.href = result.url;
  link.download = buildFilename(format.ext);
  document.body.appendChild(link);
  link.click();
  link.remove();
  saved = true;
  $('save-label').textContent = 'Saved ✓';
}

function discard() {
  if (result && !saved && !confirm('Discard this recording? It hasn’t been saved.')) return;
  saved = true; // skip the beforeunload prompt
  closeWindow();
}

/* ================================================================== */
/* Window, badge and shared state                                      */
/* ================================================================== */

/** Compact control size, near the top-right of the user's browser window. */
async function shrinkToControls() {
  if (!myWindowId) return;
  const width = 360, height = 250;
  const anchor = opts.sourceWindowId
    ? await chrome.windows.get(opts.sourceWindowId).catch(() => null)
    : null;
  const position = anchor
    ? { left: Math.max(0, anchor.left + anchor.width - width - 24), top: anchor.top + 90 }
    : {};
  await chrome.windows.update(myWindowId, { width, height, ...position }).catch(() => {});
}

/** Grow the window for the preview, centred on the user's browser window. */
async function enlargeWindow() {
  if (!myWindowId) return;
  const width = 960, height = 660;
  try {
    await chrome.windows.update(myWindowId, { state: 'normal' });
    const anchor = opts.sourceWindowId
      ? await chrome.windows.get(opts.sourceWindowId).catch(() => null)
      : null;
    const position = anchor
      ? {
          left: Math.max(0, Math.round(anchor.left + (anchor.width - width) / 2)),
          top: Math.max(0, Math.round(anchor.top + (anchor.height - height) / 2)),
        }
      : {};
    await chrome.windows.update(myWindowId, { width, height, focused: true, ...position });
  } catch (err) {
    console.warn('[Snap Capture recorder] could not resize window:', err);
  }
}

function writeState() {
  chrome.storage.session.set({
    [STATE_KEY]: { phase: 'recording', windowId: myWindowId, source: opts.source, startedAt, pausedMs, pausedAt },
  });
}

function setBadge(text, color) {
  if (color) chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
}

async function countdown(seconds) {
  showView('countdown');
  for (let n = seconds; n > 0; n--) {
    $('countdown').textContent = n;
    setBadge(String(n), '#2A3BFF');
    await sleep(1000);
  }
  setBadge('', null);
}

function closeWindow() {
  stopAllStreams();
  if (myWindowId) chrome.windows.remove(myWindowId).catch(() => window.close());
  else window.close();
}

/* ================================================================== */
/* Helpers                                                             */
/* ================================================================== */

/** Remember a stream so it can be stopped later; returns it unchanged. */
function track(stream) {
  streams.push(stream);
  return stream;
}

/** Stop every capture (turns off Chrome's "sharing" indicators) and the mixer. */
function stopAllStreams() {
  for (const s of streams) s.getTracks().forEach((t) => t.stop());
  streams = [];
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
}

function elapsedMs() {
  if (!startedAt) return 0;
  return Math.max(0, (pausedAt || Date.now()) - startedAt - pausedMs);
}

function renderTimer() {
  $('timer').textContent = formatDuration(elapsedMs());
}

function showView(name) {
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
}

function setPrep(text) {
  $('prep-text').textContent = text;
  showView('prep');
}

function showError(text) {
  clearInterval(timerId);
  chrome.storage.session.remove(STATE_KEY);
  setBadge('', null);
  $('error-text').textContent = text;
  showView('error');
}

function addWarning(text) {
  const el = $('warn');
  el.textContent = el.textContent ? `${el.textContent} ${text}` : text;
}

function friendlyError(err) {
  if (err?.name === 'NotAllowedError') return 'Permission to record was denied.';
  if (err?.name === 'NotReadableError') return 'Chrome couldn’t read the screen or tab. Is another app capturing it?';
  return err?.message || String(err);
}

function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** e.g. recording_2026-11-28_14-03-22.mp4 */
function buildFilename(ext) {
  const d = new Date(startedAt || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return `recording_${date}_${time}.${ext}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
