/**
 * editor.js
 * ---------
 * Shows a finished capture, lets the user annotate it, and saves a PNG.
 *
 * URL forms:
 *   editor.html?id=capture_123
 *       Load an image that background.js stored in chrome.storage.local.
 *   editor.html?mode=desktop&from=<tabId>
 *       Run a Full Screen capture from this page first. It has to happen
 *       here because getUserMedia doesn't exist in the service worker, and
 *       the popup closes as soon as the screen picker takes focus.
 *
 * Annotation model
 * ----------------
 * Annotations are kept as a list of *shape objects*, not pixels, so every
 * one stays editable: it can be selected, moved, resized, recoloured, and
 * (for text) retyped at any time. They live on a transparent <canvas>
 * that sits exactly on top of the screenshot <img>, at the image's full
 * resolution. Coordinates are in image pixels.
 *
 *   { id, type: 'pen',     points: [[x, y], …], color, width }
 *   { id, type: 'rect',    x, y, w, h,          color, width }
 *   { id, type: 'ellipse', x, y, w, h,          color, width }
 *   { id, type: 'arrow',   x1, y1, x2, y2,      color, width }
 *   { id, type: 'text',    x, y, text,          color, fontSize }
 *
 * Shapes are saved to chrome.storage.local under `annotations_<captureId>`,
 * so reopening or reloading the capture brings them back still editable.
 * Save PNG draws the screenshot plus all shapes onto one canvas.
 *
 * Crop
 * ----
 * Cropping is non-destructive: `editor.crop` ({ x, y, w, h } in image px, or
 * null) only changes which part of the image is shown and saved. The <img>
 * shows the region via CSS `object-view-box` and the annotation canvas is
 * resized to it, so nothing is re-encoded until Save. The crop is part of
 * every undo snapshot, so Ctrl+Z steps back through crops to the original.
 */

const CAPTURE_KEY_PREFIX = 'capture_';
const ANNOTATIONS_KEY_PREFIX = 'annotations_';
const PREFS_KEY = 'editor_prefs';
const params = new URLSearchParams(location.search);

const ACCENT = '#2A3BFF';
const LINE_HEIGHT = 1.25;
const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const MAX_HISTORY = 100;

const ui = {
  image: document.getElementById('capture'),
  wrap: document.getElementById('canvas-wrap'),
  overlay: document.getElementById('overlay'),
  message: document.getElementById('message'),
  messageText: document.getElementById('message-text'),
  spinner: document.getElementById('spinner'),
  closeBtn: document.getElementById('close-btn'),
  meta: document.getElementById('meta'),
  saveBtn: document.getElementById('save-btn'),
  editBtn: document.getElementById('edit-btn'),
  editLabel: document.getElementById('edit-label'),
  annotateBar: document.getElementById('annotate-bar'),
  toolButtons: [...document.querySelectorAll('[data-tool]')],
  swatches: [...document.querySelectorAll('[data-color]')],
  colorInput: document.getElementById('color-input'),
  sizeInput: document.getElementById('size-input'),
  sizeValue: document.getElementById('size-value'),
  undoBtn: document.getElementById('undo-btn'),
  redoBtn: document.getElementById('redo-btn'),
  deleteBtn: document.getElementById('delete-btn'),
  zoomBtn: document.getElementById('zoom-btn'),
  cropBtn: document.getElementById('crop-btn'),
  cropApplyBtn: document.getElementById('crop-apply-btn'),
  cropCancelBtn: document.getElementById('crop-cancel-btn'),
  cropResetBtn: document.getElementById('crop-reset-btn'),
  toast: document.getElementById('toast'),
};

const ctx = ui.overlay.getContext('2d');

/** The capture currently on screen: { dataUrl, source, createdAt, note?, ... } */
let capture = null;
let captureId = null;

/** All annotation state lives here. */
const editor = {
  active: false,        // edit mode on/off
  tool: 'pen',
  color: '#ff3b30',
  size: 4,              // toolbar "Size" slider value (1–20)
  unit: 1,              // image px per size step (bigger for huge/HiDPI images)
  shapes: [],
  nextId: 1,
  selectedId: null,
  undoStack: [],        // JSON snapshots of { shapes, crop }
  redoStack: [],
  pendingSnapshot: null,// "before" snapshot of a change in progress
  drag: null,           // current pointer interaction
  textEdit: null,       // { shape, isNew, original, el } while typing
  crop: null,           // applied crop { x, y, w, h } in image px, or null
  cropping: null,       // while crop mode is on: { rect, drag }
  view: { x: 0, y: 0, w: 0, h: 0 }, // image region currently on screen
};

/** Full screenshot size in pixels (set when the image loads). */
let imageSize = { w: 0, h: 0 };

/* ================================================================== */
/* Wiring                                                              */
/* ================================================================== */

ui.saveBtn.addEventListener('click', saveImage);
ui.editBtn.addEventListener('click', () => setEditMode(!editor.active));
ui.closeBtn.addEventListener('click', closeThisTab);

// Outside edit mode, clicking the image toggles fit / actual size.
ui.wrap.addEventListener('click', () => { if (!editor.active) toggleZoom(); });
ui.zoomBtn.addEventListener('click', toggleZoom);

for (const btn of ui.toolButtons) btn.addEventListener('click', () => setTool(btn.dataset.tool));
for (const sw of ui.swatches) sw.addEventListener('click', () => applyColor(sw.dataset.color, true));
ui.colorInput.addEventListener('input', () => applyColor(ui.colorInput.value, false));
ui.colorInput.addEventListener('change', () => { commitChange(); savePrefs(); });
ui.sizeInput.addEventListener('input', () => applySize(Number(ui.sizeInput.value)));
ui.sizeInput.addEventListener('change', () => { commitChange(); savePrefs(); });
ui.undoBtn.addEventListener('click', undo);
ui.redoBtn.addEventListener('click', redo);
ui.deleteBtn.addEventListener('click', deleteSelected);
ui.cropBtn.addEventListener('click', () => (editor.cropping ? cancelCrop() : enterCropMode()));
ui.cropApplyBtn.addEventListener('click', applyCrop);
ui.cropCancelBtn.addEventListener('click', cancelCrop);
ui.cropResetBtn.addEventListener('click', resetCropRect);

ui.overlay.addEventListener('pointerdown', onPointerDown);
ui.overlay.addEventListener('pointermove', onPointerMove);
ui.overlay.addEventListener('pointerup', onPointerUp);
ui.overlay.addEventListener('pointercancel', onPointerUp);
ui.overlay.addEventListener('dblclick', onDoubleClick);

document.addEventListener('keydown', onKeyDown);
window.addEventListener('resize', () => { layoutTextEditor(); requestRender(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) saveAnnotations(); });

init();

async function init() {
  try {
    await loadPrefs();
    if (params.get('mode') === 'desktop') {
      await runDesktopCapture();
    } else {
      await loadStoredCapture(params.get('id'));
    }
  } catch (err) {
    console.error('[Snap Capture]', err);
    showMessage(err.message || String(err), { error: true, closable: true });
  }
}

/* ================================================================== */
/* Loading a capture                                                   */
/* ================================================================== */

async function loadStoredCapture(id) {
  if (!id || !id.startsWith(CAPTURE_KEY_PREFIX)) {
    throw new Error('There is no capture to show. Click the Snap Capture toolbar icon to take one.');
  }
  const { [id]: record } = await chrome.storage.local.get(id);
  if (!record?.dataUrl) {
    throw new Error('This capture is no longer available. Older captures are cleaned up automatically.');
  }
  showCapture(id, record);
}

function showCapture(id, record) {
  capture = record;
  captureId = id;

  ui.image.onload = async () => {
    const { naturalWidth: w, naturalHeight: h } = ui.image;
    imageSize = { w, h };
    // One "size" step ≈ 1 CSS px on a typical screenshot; scale up for huge images.
    editor.unit = Math.max(1, w / 1600);

    await loadAnnotations();

    ui.message.hidden = true;
    ui.wrap.hidden = false;
    ui.saveBtn.disabled = false;
    ui.editBtn.disabled = false;

    // Show the saved crop (if any) and size the annotation canvas to match.
    applyView();
    if (record.pageTitle) ui.meta.title = `${record.pageTitle}\n${record.pageUrl || ''}`;

    document.title = `${record.source || 'Screenshot'} · Snap Capture`;
    if (record.note) showToast(record.note, 6000);
    requestRender();
  };
  ui.image.onerror = () => showMessage('The captured image could not be displayed.', { error: true, closable: true });

  ui.image.src = record.dataUrl;
}

/* ================================================================== */
/* Full Screen capture (chrome.desktopCapture)                         */
/* ================================================================== */

async function runDesktopCapture() {
  ui.meta.textContent = 'Full screen';
  showMessage('Choose a screen or window in the dialog…', { spinner: true });

  // 1. Ask the user which screen/window to share.
  const streamId = await new Promise((resolve) =>
    chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'], resolve)
  );
  if (!streamId) {
    showMessage('Screen capture was cancelled.', { closable: true });
    return;
  }

  // 2. Turn the stream ID into a live video stream at full resolution.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: streamId,
        maxWidth: 8192,
        maxHeight: 8192,
      },
    },
  });

  // 3. Switch back to the tab the user was on, so the shot shows their page
  //    rather than this "Choose a screen…" placeholder. Then grab one frame.
  const editorTab = await chrome.tabs.getCurrent();
  const sourceTabId = Number(params.get('from')) || null;
  let dataUrl;

  try {
    if (sourceTabId) await chrome.tabs.update(sourceTabId, { active: true }).catch(() => {});
    await sleep(600); // let the screen repaint after the picker / tab switch
    dataUrl = await grabFrameAsDataUrl(stream);
  } finally {
    stream.getTracks().forEach((track) => track.stop());
    if (editorTab) await chrome.tabs.update(editorTab.id, { active: true }).catch(() => {});
  }

  // 4. Persist it like the other modes, so reloading this tab still works.
  const record = { dataUrl, source: 'Full screen', createdAt: Date.now() };
  // "_i" marks incognito captures so they're wiped with the session (see background.js).
  const id = `${CAPTURE_KEY_PREFIX}${record.createdAt}${chrome.extension.inIncognitoContext ? '_i' : ''}`;
  await chrome.storage.local.set({ [id]: record });
  history.replaceState(null, '', `?id=${id}`);

  showCapture(id, record);
}

/**
 * Read one frame from the stream. ImageCapture.grabFrame() is preferred
 * because it works even while this tab is in the background; a <video>
 * element is the fallback.
 */
async function grabFrameAsDataUrl(stream) {
  const [track] = stream.getVideoTracks();
  let frame = null;

  if ('ImageCapture' in window) {
    try {
      frame = await withTimeout(new ImageCapture(track).grabFrame(), 3000);
    } catch (err) {
      console.warn('[Snap Capture] ImageCapture failed, using <video> fallback:', err);
    }
  }
  if (!frame) frame = await frameFromVideo(stream);

  // ImageBitmap exposes width/height; <video> exposes videoWidth/videoHeight.
  const width = frame.videoWidth || frame.width;
  const height = frame.videoHeight || frame.height;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(frame, 0, 0, width, height);
  if (typeof frame.close === 'function') frame.close();

  return canvas.toDataURL('image/png');
}

async function frameFromVideo(stream) {
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  await sleep(150); // make sure a real frame has been decoded
  return video;
}

/* ================================================================== */
/* Save (merge annotations + download)                                 */
/* ================================================================== */

/** Flatten screenshot + annotations into one PNG and download it. */
async function saveImage() {
  if (!capture) return;
  commitTextEdit(); // include text that is still being typed
  if (editor.cropping) applyCrop(); // Ctrl+S mid-crop: keep what's framed

  try {
    const blob = await renderMergedPng();
    const url = URL.createObjectURL(blob);

    const link = document.createElement('a');
    link.href = url;
    link.download = buildFilename(capture.createdAt);
    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    showToast(`Downloading ${link.download}`);
  } catch (err) {
    console.error('[Snap Capture]', err);
    showToast(`Couldn't save: ${err.message}`, 5000);
  }
}

async function renderMergedPng() {
  // No annotations and no crop: hand back the original bytes untouched.
  if (!editor.shapes.length && !editor.crop) return (await fetch(capture.dataUrl)).blob();

  const region = editor.crop || fullImageRect();
  const canvas = document.createElement('canvas');
  canvas.width = region.w;
  canvas.height = region.h;
  const out = canvas.getContext('2d');
  out.translate(-region.x, -region.y); // only the cropped region lands on the canvas
  out.drawImage(ui.image, 0, 0);
  for (const shape of editor.shapes) drawShape(out, shape); // no selection handles

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png')
  );
}

/* ================================================================== */
/* Edit mode, tools and toolbar controls                               */
/* ================================================================== */

function setEditMode(on) {
  if (!capture) return;
  if (!on) {
    if (editor.cropping) cancelCrop();
    commitTextEdit();
    select(null);
  }
  editor.active = on;
  document.body.classList.toggle('editing', on);
  ui.annotateBar.hidden = !on;
  ui.editBtn.classList.toggle('active', on);
  ui.editLabel.textContent = on ? 'Done' : 'Edit';
  ui.editBtn.title = on ? 'Finish editing (Esc)' : 'Edit (E)';
  if (on) setTool(editor.tool);
  requestRender();
}

function setTool(tool) {
  commitTextEdit();
  editor.tool = tool;
  for (const btn of ui.toolButtons) btn.setAttribute('aria-pressed', String(btn.dataset.tool === tool));
  if (tool === 'pen') select(null); // a selection would steal pen strokes
  ui.overlay.style.cursor = baseCursor();
}

/** Colour from a swatch or the picker: becomes the default and recolours the selection. */
function applyColor(color, isFinal) {
  editor.color = color;
  ui.colorInput.value = color;
  syncSwatches();

  const shape = getSelected();
  if (shape) {
    beginChange();
    shape.color = color;
    if (editor.textEdit?.shape === shape) layoutTextEditor();
    requestRender();
  }
  if (isFinal) { commitChange(); savePrefs(); }
}

/** Size slider: stroke width for lines, font size for text. */
function applySize(size) {
  editor.size = size;
  ui.sizeValue.textContent = size;

  const shape = getSelected();
  if (shape) {
    beginChange();
    if (shape.type === 'text') shape.fontSize = fontSizeFor(size);
    else shape.width = strokeWidthFor(size);
    if (editor.textEdit?.shape === shape) layoutTextEditor();
    requestRender();
  }
}

function syncSwatches() {
  const c = editor.color.toLowerCase();
  for (const sw of ui.swatches) sw.setAttribute('aria-pressed', String(sw.dataset.color === c));
}

/** Reflect a newly selected shape's colour and size in the toolbar. */
function syncControlsFromShape(shape) {
  editor.color = shape.color;
  ui.colorInput.value = shape.color;
  syncSwatches();
  const size = shape.type === 'text'
    ? Math.round((shape.fontSize / editor.unit - 16) / 4)
    : Math.round(shape.width / editor.unit);
  editor.size = clamp(size, 1, 20);
  ui.sizeInput.value = editor.size;
  ui.sizeValue.textContent = editor.size;
}

function strokeWidthFor(size) { return size * editor.unit; }
function fontSizeFor(size) { return (16 + size * 4) * editor.unit; }

function toggleZoom() {
  const actual = ui.wrap.classList.toggle('actual-size');
  ui.zoomBtn.textContent = actual ? '100%' : 'Fit';
  layoutTextEditor();
  requestRender(); // handle sizes depend on zoom
}

/* ================================================================== */
/* Selection                                                           */
/* ================================================================== */

function getShape(id) { return editor.shapes.find((s) => s.id === id) || null; }
function getSelected() { return editor.selectedId == null ? null : getShape(editor.selectedId); }

function select(id) {
  editor.selectedId = id;
  const shape = getSelected();
  if (shape) syncControlsFromShape(shape);
  ui.deleteBtn.disabled = !shape;
  requestRender();
}

function deleteSelected() {
  const shape = getSelected();
  if (!shape) return;
  if (editor.textEdit?.shape === shape) cancelTextEdit();
  beginChange();
  editor.shapes = editor.shapes.filter((s) => s !== shape);
  select(null);
  commitChange();
}

/* ================================================================== */
/* Undo / redo (snapshots of shapes + crop)                            */
/* ================================================================== */

function snapshot() { return JSON.stringify({ shapes: editor.shapes, crop: editor.crop }); }

/** Remember the state before a change. Safe to call repeatedly. */
function beginChange() {
  if (editor.pendingSnapshot === null) editor.pendingSnapshot = snapshot();
}

/** Finish a change: push an undo step if anything actually changed. */
function commitChange() {
  if (editor.pendingSnapshot === null) return;
  const before = editor.pendingSnapshot;
  editor.pendingSnapshot = null;
  if (before === snapshot()) return;

  editor.undoStack.push(before);
  if (editor.undoStack.length > MAX_HISTORY) editor.undoStack.shift();
  editor.redoStack = [];
  afterChange();
}

function undo() { stepHistory(editor.undoStack, editor.redoStack); }
function redo() { stepHistory(editor.redoStack, editor.undoStack); }

function stepHistory(from, to) {
  if (editor.cropping) { cancelCrop(); return; } // first Ctrl+Z just leaves crop mode
  commitTextEdit();
  commitChange();
  if (!from.length) return;
  to.push(snapshot());
  const state = JSON.parse(from.pop());
  const cropChanged = JSON.stringify(state.crop) !== JSON.stringify(editor.crop);
  editor.shapes = state.shapes;
  editor.crop = state.crop;
  if (!getSelected()) editor.selectedId = null;
  ui.deleteBtn.disabled = !getSelected();
  applyView();
  if (cropChanged) showToast(editor.crop ? 'Crop changed' : 'Back to the original image');
  afterChange();
}

function afterChange() {
  ui.undoBtn.disabled = !editor.undoStack.length;
  ui.redoBtn.disabled = !editor.redoStack.length;
  saveAnnotationsSoon();
  requestRender();
}

/* ================================================================== */
/* Pointer interaction                                                 */
/* ================================================================== */

/** Convert a pointer event to image-pixel coordinates (of the full image). */
function toImagePoint(e) {
  const r = ui.overlay.getBoundingClientRect();
  const k = ui.overlay.width / r.width;
  return { x: (e.clientX - r.left) * k + editor.view.x, y: (e.clientY - r.top) * k + editor.view.y };
}

/** Screen pixels per image pixel (used to keep handles a constant size on screen). */
function displayScale() {
  const w = ui.overlay.getBoundingClientRect().width;
  return w && ui.overlay.width ? w / ui.overlay.width : 1;
}

function onPointerDown(e) {
  if (!editor.active || e.button !== 0) return;
  e.preventDefault();
  if (editor.cropping) return cropPointerDown(e);

  // A click outside the text being typed just finishes that text.
  if (editor.textEdit) { commitTextEdit(); return; }

  const p = toImagePoint(e);
  const tool = editor.tool;
  const selected = getSelected();

  // 1. Handles or body of the selected shape win, whatever the tool.
  if (selected) {
    const handle = hitHandle(selected, p);
    if (handle) {
      return beginDrag(e, {
        kind: 'resize', id: selected.id, handle: handle.id, start: p,
        orig: clone(selected), origBounds: getBounds(selected),
      });
    }
    if (tool !== 'pen' && hitShape(selected, p, true)) {
      if (tool === 'text' && selected.type === 'text') return startTextEdit(selected, false);
      return beginDrag(e, { kind: 'move', id: selected.id, start: p, orig: clone(selected) });
    }
  }

  // 2. Select tool: pick the shape under the pointer and start moving it.
  if (tool === 'select') {
    const hit = findShapeAt(p, { includePen: true });
    select(hit ? hit.id : null);
    if (hit) beginDrag(e, { kind: 'move', id: hit.id, start: p, orig: clone(hit) });
    return;
  }

  // 3. Text tool: click existing text to edit it, or empty space to add text.
  if (tool === 'text') {
    const hit = findShapeAt(p, { types: ['text'] });
    if (hit) { select(hit.id); return startTextEdit(hit, false); }
    const fontSize = fontSizeFor(editor.size);
    return startTextEdit({
      id: editor.nextId++, type: 'text', text: '',
      x: p.x, y: p.y - (fontSize * LINE_HEIGHT) / 2, // centre first line on the click
      color: editor.color, fontSize,
    }, true);
  }

  // 4. Shape tools: grabbing an existing shape's outline moves it…
  if (tool !== 'pen') {
    const hit = findShapeAt(p, { includePen: false });
    if (hit) {
      select(hit.id);
      return beginDrag(e, { kind: 'move', id: hit.id, start: p, orig: clone(hit) });
    }
  }

  // …otherwise start drawing a new one.
  select(null);
  const base = { id: editor.nextId++, color: editor.color, width: strokeWidthFor(editor.size) };
  const shape =
    tool === 'pen'   ? { ...base, type: 'pen', points: [[p.x, p.y]] } :
    tool === 'arrow' ? { ...base, type: 'arrow', x1: p.x, y1: p.y, x2: p.x, y2: p.y } :
                       { ...base, type: tool, x: p.x, y: p.y, w: 0, h: 0 }; // rect / ellipse
  beginChange();
  editor.shapes.push(shape);
  beginDrag(e, { kind: 'draw', id: shape.id, start: p });
}

function beginDrag(e, drag) {
  ui.overlay.setPointerCapture(e.pointerId);
  beginChange();
  editor.drag = drag;
}

function onPointerMove(e) {
  if (!editor.active) return;
  if (editor.cropping) return cropPointerMove(e);
  const p = toImagePoint(e);
  const drag = editor.drag;

  if (!drag) { updateHoverCursor(p); return; }

  const shape = getShape(drag.id);
  if (!shape) return;

  if (drag.kind === 'draw') updateDrawing(shape, drag.start, p, e.shiftKey);
  else if (drag.kind === 'move') moveShape(shape, drag.orig, p.x - drag.start.x, p.y - drag.start.y);
  else if (drag.kind === 'resize') resizeShape(shape, drag, p, e.shiftKey);
  requestRender();
}

function onPointerUp(e) {
  if (editor.cropping) return cropPointerUp(e);
  const drag = editor.drag;
  if (!drag) return;
  editor.drag = null;
  if (ui.overlay.hasPointerCapture(e.pointerId)) ui.overlay.releasePointerCapture(e.pointerId);

  const shape = getShape(drag.id);
  if (drag.kind === 'draw' && shape) {
    if (isTooSmall(shape)) {
      editor.shapes = editor.shapes.filter((s) => s !== shape); // a click, not a drag
    } else if (shape.type !== 'pen') {
      select(shape.id); // ready to tweak straight away
    }
  }
  commitChange();
  requestRender();
}

function onDoubleClick(e) {
  if (!editor.active || editor.textEdit || editor.cropping) return;
  const hit = findShapeAt(toImagePoint(e), { types: ['text'] });
  if (hit) { select(hit.id); startTextEdit(hit, false); }
}

/** While drawing: update the new shape from the drag start to the pointer. */
function updateDrawing(shape, start, p, shift) {
  if (shape.type === 'pen') {
    const [lx, ly] = shape.points[shape.points.length - 1];
    if (Math.hypot(p.x - lx, p.y - ly) * displayScale() >= 1.5) shape.points.push([p.x, p.y]);
    return;
  }
  if (shape.type === 'arrow') {
    const end = shift ? snapAngle(start, p) : p;
    shape.x2 = end.x;
    shape.y2 = end.y;
    return;
  }
  // rect / ellipse — Shift keeps it square / circular
  let dx = p.x - start.x;
  let dy = p.y - start.y;
  if (shift) {
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * m;
    dy = Math.sign(dy || 1) * m;
  }
  shape.x = Math.min(start.x, start.x + dx);
  shape.y = Math.min(start.y, start.y + dy);
  shape.w = Math.abs(dx);
  shape.h = Math.abs(dy);
}

function isTooSmall(shape) {
  const min = 3 / displayScale();
  switch (shape.type) {
    case 'rect':
    case 'ellipse': return shape.w < min || shape.h < min;
    case 'arrow': return Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) < min * 2;
    default: return false; // a single pen point is a dot — keep it
  }
}

/** Snap a line to the nearest 45° while Shift is held. */
function snapAngle(from, to) {
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / step) * step;
  return { x: from.x + Math.cos(angle) * len, y: from.y + Math.sin(angle) * len };
}

/* ================================================================== */
/* Geometry: bounds, move, resize, hit-testing                         */
/* ================================================================== */

function getBounds(s) {
  switch (s.type) {
    case 'rect':
    case 'ellipse': return { x: s.x, y: s.y, w: s.w, h: s.h };
    case 'arrow': return boundsOfPoints([[s.x1, s.y1], [s.x2, s.y2]]);
    case 'pen': return boundsOfPoints(s.points);
    case 'text': {
      const { w, h } = measureText(s);
      return { x: s.x, y: s.y, w, h };
    }
  }
}

function boundsOfPoints(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function measureText(s) {
  ctx.save();
  ctx.font = fontString(s.fontSize);
  const lines = (s.text || ' ').split('\n');
  const w = Math.max(...lines.map((line) => ctx.measureText(line || ' ').width));
  ctx.restore();
  return { w, h: lines.length * s.fontSize * LINE_HEIGHT };
}

/** Translate a shape by (dx, dy) relative to its state when the drag began. */
function moveShape(s, orig, dx, dy) {
  switch (s.type) {
    case 'arrow':
      s.x1 = orig.x1 + dx; s.y1 = orig.y1 + dy;
      s.x2 = orig.x2 + dx; s.y2 = orig.y2 + dy;
      break;
    case 'pen':
      s.points = orig.points.map(([x, y]) => [x + dx, y + dy]);
      break;
    default: // rect, ellipse, text
      s.x = orig.x + dx;
      s.y = orig.y + dy;
  }
}

/** Drag a resize handle. Handle ids: nw n ne e se s sw w (box), p1 p2 (arrow ends). */
function resizeShape(s, drag, p, shift) {
  const { handle, orig, origBounds: b0 } = drag;

  if (s.type === 'arrow') {
    const other = handle === 'p1' ? { x: orig.x2, y: orig.y2 } : { x: orig.x1, y: orig.y1 };
    const end = shift ? snapAngle(other, p) : p;
    if (handle === 'p1') { s.x1 = end.x; s.y1 = end.y; } else { s.x2 = end.x; s.y2 = end.y; }
    return;
  }

  if (s.type === 'text') {
    // Corner handles scale the font, keeping the opposite corner fixed.
    const ax = handle.includes('w') ? b0.x + b0.w : b0.x;
    const ay = handle.includes('n') ? b0.y + b0.h : b0.y;
    const scale = Math.max(Math.abs(p.x - ax) / b0.w, Math.abs(p.y - ay) / b0.h);
    s.fontSize = Math.max(6, orig.fontSize * scale);
    const k = s.fontSize / orig.fontSize;
    s.x = handle.includes('w') ? ax - b0.w * k : ax;
    s.y = handle.includes('n') ? ay - b0.h * k : ay;
    return;
  }

  // rect / ellipse / pen: move the dragged edges of the bounding box.
  let left = b0.x, right = b0.x + b0.w, top = b0.y, bottom = b0.y + b0.h;
  if (handle.includes('w')) left = p.x;
  if (handle.includes('e')) right = p.x;
  if (handle.includes('n')) top = p.y;
  if (handle.includes('s')) bottom = p.y;

  if (s.type === 'pen') {
    // Map every point from the old box to the new one (dragging past the
    // opposite edge mirrors the stroke, as you'd expect).
    const mapX = (x) => (b0.w ? left + ((x - b0.x) / b0.w) * (right - left) : x + (left - b0.x));
    const mapY = (y) => (b0.h ? top + ((y - b0.y) / b0.h) * (bottom - top) : y + (top - b0.y));
    s.points = orig.points.map(([x, y]) => [mapX(x), mapY(y)]);
    return;
  }

  s.x = Math.min(left, right);
  s.y = Math.min(top, bottom);
  s.w = Math.abs(right - left);
  s.h = Math.abs(bottom - top);
}

function getHandles(s) {
  if (s.type === 'arrow') return [{ id: 'p1', x: s.x1, y: s.y1 }, { id: 'p2', x: s.x2, y: s.y2 }];
  const b = getBounds(s);
  const x = { w: b.x, c: b.x + b.w / 2, e: b.x + b.w };
  const y = { n: b.y, m: b.y + b.h / 2, s: b.y + b.h };
  const all = [
    { id: 'nw', x: x.w, y: y.n }, { id: 'n', x: x.c, y: y.n }, { id: 'ne', x: x.e, y: y.n },
    { id: 'e', x: x.e, y: y.m }, { id: 'se', x: x.e, y: y.s }, { id: 's', x: x.c, y: y.s },
    { id: 'sw', x: x.w, y: y.s }, { id: 'w', x: x.w, y: y.m },
  ];
  return s.type === 'text' ? all.filter((h) => h.id.length === 2) : all; // text: corners only
}

function hitHandle(s, p) {
  const r = 10 / displayScale(); // generous grab area around each handle
  return getHandles(s).find((h) => Math.abs(p.x - h.x) <= r && Math.abs(p.y - h.y) <= r) || null;
}

/**
 * Is point p on shape s? Outlines are hit near their stroke only, so you
 * can still click things inside an empty box; `interior` also accepts the
 * inside (used for the already-selected shape, so it's easy to drag).
 */
function hitShape(s, p, interior = false) {
  const tol = (s.width || 0) / 2 + 6 / displayScale();
  switch (s.type) {
    case 'rect': {
      const outer = p.x >= s.x - tol && p.x <= s.x + s.w + tol && p.y >= s.y - tol && p.y <= s.y + s.h + tol;
      const inner = p.x > s.x + tol && p.x < s.x + s.w - tol && p.y > s.y + tol && p.y < s.y + s.h - tol;
      return interior ? outer : outer && !inner;
    }
    case 'ellipse': {
      const rx = s.w / 2, ry = s.h / 2;
      if (rx < 1 || ry < 1) return distToSegment(p, s.x, s.y, s.x + s.w, s.y + s.h) <= tol;
      const d = Math.hypot((p.x - s.x - rx) / rx, (p.y - s.y - ry) / ry);
      const nearEdge = Math.abs(d - 1) * Math.min(rx, ry) <= tol;
      return interior ? d <= 1 || nearEdge : nearEdge;
    }
    case 'arrow':
      return distToSegment(p, s.x1, s.y1, s.x2, s.y2) <= tol;
    case 'pen': {
      const pts = s.points;
      if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= tol;
      for (let i = 1; i < pts.length; i++) {
        if (distToSegment(p, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol) return true;
      }
      return interior && pointInBounds(p, getBounds(s), 0);
    }
    case 'text':
      return pointInBounds(p, getBounds(s), 4 / displayScale());
  }
  return false;
}

/** Topmost shape under p. */
function findShapeAt(p, { includePen = true, types = null } = {}) {
  for (let i = editor.shapes.length - 1; i >= 0; i--) {
    const s = editor.shapes[i];
    if (types && !types.includes(s.type)) continue;
    if (!includePen && s.type === 'pen') continue;
    if (hitShape(s, p)) return s;
  }
  return null;
}

const HANDLE_CURSORS = {
  nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize',
  n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', p1: 'grab', p2: 'grab',
};

function baseCursor() {
  return editor.tool === 'select' ? 'default' : editor.tool === 'text' ? 'text' : 'crosshair';
}

function updateHoverCursor(p) {
  let cursor = baseCursor();
  const selected = getSelected();
  const handle = selected && hitHandle(selected, p);

  if (handle) cursor = HANDLE_CURSORS[handle.id];
  else if (selected && editor.tool !== 'pen' && hitShape(selected, p, true)) cursor = 'move';
  else if (editor.tool === 'select' && findShapeAt(p)) cursor = 'move';
  else if (['rect', 'ellipse', 'arrow'].includes(editor.tool) && findShapeAt(p, { includePen: false })) cursor = 'move';

  ui.overlay.style.cursor = cursor;
}

/* ================================================================== */
/* Text editing (a <textarea> laid over the image)                     */
/* ================================================================== */

function startTextEdit(shape, isNew) {
  commitTextEdit();
  beginChange();
  if (isNew) editor.shapes.push(shape);

  const el = document.createElement('textarea');
  el.className = 'text-editor';
  el.value = shape.text;
  el.placeholder = 'Type…';
  el.spellcheck = false;
  el.wrap = 'off';
  el.setAttribute('aria-label', 'Annotation text');
  ui.wrap.appendChild(el);

  editor.textEdit = { shape, isNew, original: shape.text, el };
  select(shape.id);
  layoutTextEditor();

  el.addEventListener('input', () => { shape.text = el.value; layoutTextEditor(); });
  el.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep tool shortcuts from firing while typing
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelTextEdit(); }
  });
  el.addEventListener('blur', () => commitTextEdit());

  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
  requestRender(); // hides the canvas copy of this text while editing
}

/** Position and size the textarea to sit exactly over the text on the image. */
function layoutTextEditor() {
  const te = editor.textEdit;
  if (!te) return;
  const { shape, el } = te;
  const k = displayScale();
  Object.assign(el.style, {
    left: `${(shape.x - editor.view.x) * k}px`,
    top: `${(shape.y - editor.view.y) * k}px`,
    font: fontString(shape.fontSize * k),
    lineHeight: String(LINE_HEIGHT),
    color: shape.color,
  });
  // Grow to fit the content.
  el.style.width = '0';
  el.style.height = '0';
  el.style.width = `${el.scrollWidth + 4}px`;
  el.style.height = `${el.scrollHeight}px`;
}

function commitTextEdit() {
  const te = editor.textEdit;
  if (!te) return;
  editor.textEdit = null; // set first: removing the element fires blur
  te.el.remove();

  const text = te.shape.text.replace(/\s+$/, '');
  te.shape.text = text;
  if (!text.trim()) {
    // Empty text is removed (or never added).
    editor.shapes = editor.shapes.filter((s) => s !== te.shape);
    if (editor.selectedId === te.shape.id) select(null);
  }
  commitChange();
  requestRender();
}

function cancelTextEdit() {
  const te = editor.textEdit;
  if (!te) return;
  te.shape.text = te.isNew ? '' : te.original;
  commitTextEdit();
}

/* ================================================================== */
/* Rendering                                                           */
/* ================================================================== */

let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(render);
}

function render() {
  renderQueued = false;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ui.overlay.width, ui.overlay.height);
  // Shapes use full-image coordinates; shift so the visible region starts at 0,0.
  ctx.setTransform(1, 0, 0, 1, -editor.view.x, -editor.view.y);

  const editing = editor.textEdit?.shape;
  for (const shape of editor.shapes) {
    if (shape !== editing) drawShape(ctx, shape);
  }

  if (editor.cropping) { drawCropOverlay(ctx); return; }

  const selected = getSelected();
  if (editor.active && selected && selected !== editing) drawSelection(ctx, selected);
}

function fontString(size) {
  return `600 ${size}px ${FONT_FAMILY}`;
}

/** Draw one annotation. Used for the live overlay and for the saved PNG. */
function drawShape(c, s) {
  c.save();
  c.strokeStyle = s.color;
  c.fillStyle = s.color;
  c.lineWidth = s.width;
  c.lineCap = 'round';
  c.lineJoin = 'round';

  switch (s.type) {
    case 'rect':
      c.strokeRect(s.x, s.y, s.w, s.h);
      break;

    case 'ellipse':
      c.beginPath();
      c.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.max(s.w / 2, 0.5), Math.max(s.h / 2, 0.5), 0, 0, Math.PI * 2);
      c.stroke();
      break;

    case 'arrow':
      drawArrow(c, s);
      break;

    case 'pen':
      drawPen(c, s);
      break;

    case 'text': {
      c.font = fontString(s.fontSize);
      c.textBaseline = 'middle';
      const lh = s.fontSize * LINE_HEIGHT;
      s.text.split('\n').forEach((line, i) => c.fillText(line, s.x, s.y + lh * (i + 0.5)));
      break;
    }
  }
  c.restore();
}

function drawArrow(c, s) {
  const { x1, y1, x2, y2, width } = s;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const length = Math.hypot(x2 - x1, y2 - y1);
  const head = Math.min(length, Math.max(width * 4, 16 * editor.unit));
  const spread = 0.45; // half-angle of the head, in radians

  // Shaft stops inside the head so its round cap doesn't poke out of the tip.
  c.beginPath();
  c.moveTo(x1, y1);
  c.lineTo(x2 - Math.cos(angle) * head * 0.8, y2 - Math.sin(angle) * head * 0.8);
  c.stroke();

  c.beginPath();
  c.moveTo(x2, y2);
  c.lineTo(x2 - head * Math.cos(angle - spread), y2 - head * Math.sin(angle - spread));
  c.lineTo(x2 - head * Math.cos(angle + spread), y2 - head * Math.sin(angle + spread));
  c.closePath();
  c.fill();
}

/** Freehand stroke, smoothed with quadratic curves through segment midpoints. */
function drawPen(c, s) {
  const pts = s.points;
  if (pts.length === 1) {
    c.beginPath();
    c.arc(pts[0][0], pts[0][1], s.width / 2, 0, Math.PI * 2);
    c.fill();
    return;
  }
  c.beginPath();
  c.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i][0] + pts[i + 1][0]) / 2;
    const midY = (pts[i][1] + pts[i + 1][1]) / 2;
    c.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
  }
  const last = pts[pts.length - 1];
  c.lineTo(last[0], last[1]);
  c.stroke();
}

/** Dashed box + handles around the selected shape (never part of the saved PNG). */
function drawSelection(c, s) {
  const px = 1 / displayScale(); // one screen pixel, in image pixels
  c.save();
  c.strokeStyle = ACCENT;
  c.lineWidth = 1.5 * px;

  if (s.type !== 'arrow') {
    const b = getBounds(s);
    c.setLineDash([5 * px, 4 * px]);
    c.strokeRect(b.x, b.y, b.w, b.h);
    c.setLineDash([]);
  }

  const size = 9 * px;
  for (const h of getHandles(s)) {
    c.fillStyle = '#ffffff';
    c.beginPath();
    if (s.type === 'arrow') c.arc(h.x, h.y, size / 2 + px, 0, Math.PI * 2);
    else c.rect(h.x - size / 2, h.y - size / 2, size, size);
    c.fill();
    c.stroke();
  }
  c.restore();
}

/* ================================================================== */
/* Crop                                                                */
/* ================================================================== */

function fullImageRect() {
  return { x: 0, y: 0, w: imageSize.w, h: imageSize.h };
}

/**
 * Show the right part of the image: everything while cropping (so the crop
 * box can grow back out), otherwise the applied crop. Resizes the annotation
 * canvas to the visible region.
 */
function applyView() {
  const v = editor.cropping || !editor.crop ? fullImageRect() : editor.crop;
  editor.view = { ...v };

  const isFull = v.x === 0 && v.y === 0 && v.w === imageSize.w && v.h === imageSize.h;
  ui.image.style.objectViewBox = isFull
    ? ''
    : `inset(${v.y}px ${imageSize.w - v.x - v.w}px ${imageSize.h - v.y - v.h}px ${v.x}px)`;

  if (ui.overlay.width !== v.w) ui.overlay.width = v.w;
  if (ui.overlay.height !== v.h) ui.overlay.height = v.h;

  updateMeta();
  layoutTextEditor();
  requestRender();
}

function updateMeta() {
  if (!capture) return;
  const size = editor.crop || fullImageRect();
  ui.meta.textContent = [
    capture.source,
    `${size.w} × ${size.h} px${editor.crop ? ' (cropped)' : ''}`,
    formatTime(capture.createdAt),
  ].filter(Boolean).join('  ·  ');
}

function enterCropMode() {
  if (!capture || editor.cropping) return;
  if (!editor.active) setEditMode(true);
  commitTextEdit();
  commitChange();
  select(null);

  editor.cropping = { rect: { ...(editor.crop || fullImageRect()) }, drag: null };
  document.body.classList.add('cropping');
  ui.cropBtn.setAttribute('aria-pressed', 'true');
  ui.overlay.style.cursor = 'crosshair';
  applyView();
  ui.cropApplyBtn.focus();
}

function exitCropMode() {
  editor.cropping = null;
  document.body.classList.remove('cropping');
  ui.cropBtn.setAttribute('aria-pressed', 'false');
  ui.overlay.style.cursor = baseCursor();
  applyView();
}

/** Commit the crop box as one undoable step. A full-image box removes the crop. */
function applyCrop() {
  if (!editor.cropping) return;
  const r = clampCropRect(editor.cropping.rect);
  const isFull = r.x === 0 && r.y === 0 && r.w === imageSize.w && r.h === imageSize.h;

  beginChange();
  editor.crop = isFull ? null : r;
  exitCropMode();
  commitChange();
  showToast(isFull ? 'Showing the full image' : `Cropped to ${r.w} × ${r.h} — Ctrl+Z to undo`);
}

function cancelCrop() {
  if (editor.cropping) exitCropMode();
}

/** Crop box back to the whole screenshot (Apply then removes the crop). */
function resetCropRect() {
  if (!editor.cropping) return;
  editor.cropping.rect = fullImageRect();
  requestRender();
}

/** Whole pixels, inside the image, at least 1×1. */
function clampCropRect(r) {
  const x = clamp(Math.round(r.x), 0, imageSize.w - 1);
  const y = clamp(Math.round(r.y), 0, imageSize.h - 1);
  return {
    x, y,
    w: clamp(Math.round(r.w), 1, imageSize.w - x),
    h: clamp(Math.round(r.h), 1, imageSize.h - y),
  };
}

function clampToImage(p) {
  return { x: clamp(p.x, 0, imageSize.w), y: clamp(p.y, 0, imageSize.h) };
}

function cropPointerDown(e) {
  const p = toImagePoint(e);
  const rect = editor.cropping.rect;
  const box = { type: 'rect', ...rect };
  const handle = hitHandle(box, p);

  // A box covering the whole image can't move, so dragging inside it draws a new one.
  const coversImage = rect.w >= imageSize.w - 1 && rect.h >= imageSize.h - 1;

  let drag;
  if (handle) drag = { kind: 'resize', handle: handle.id, orig: { ...rect } };
  else if (!coversImage && pointInBounds(p, rect, 0)) drag = { kind: 'move', start: p, orig: { ...rect } };
  else drag = { kind: 'new', start: clampToImage(p), orig: { ...rect } }; // drag a fresh box

  editor.cropping.drag = drag;
  ui.overlay.setPointerCapture(e.pointerId);
}

function cropPointerMove(e) {
  const p = toImagePoint(e);
  const crop = editor.cropping;
  const drag = crop.drag;

  if (!drag) { updateCropCursor(p); return; }

  if (drag.kind === 'move') {
    const { orig } = drag;
    crop.rect = {
      ...orig,
      x: clamp(orig.x + p.x - drag.start.x, 0, imageSize.w - orig.w),
      y: clamp(orig.y + p.y - drag.start.y, 0, imageSize.h - orig.h),
    };
  } else if (drag.kind === 'new') {
    const q = clampToImage(p);
    crop.rect = {
      x: Math.min(drag.start.x, q.x), y: Math.min(drag.start.y, q.y),
      w: Math.abs(q.x - drag.start.x), h: Math.abs(q.y - drag.start.y),
    };
  } else {
    // Resize: move the dragged edges, clamped to the image.
    const q = clampToImage(p);
    const o = drag.orig;
    let left = o.x, right = o.x + o.w, top = o.y, bottom = o.y + o.h;
    if (drag.handle.includes('w')) left = q.x;
    if (drag.handle.includes('e')) right = q.x;
    if (drag.handle.includes('n')) top = q.y;
    if (drag.handle.includes('s')) bottom = q.y;
    crop.rect = {
      x: Math.min(left, right), y: Math.min(top, bottom),
      w: Math.abs(right - left), h: Math.abs(bottom - top),
    };
  }
  requestRender();
}

function cropPointerUp(e) {
  const crop = editor.cropping;
  const drag = crop?.drag;
  if (!drag) return;
  crop.drag = null;
  if (ui.overlay.hasPointerCapture(e.pointerId)) ui.overlay.releasePointerCapture(e.pointerId);

  // Ignore accidental clicks / slivers: keep the previous box.
  const min = 8 / displayScale();
  if (crop.rect.w < min || crop.rect.h < min) crop.rect = drag.orig;
  requestRender();
}

function updateCropCursor(p) {
  const rect = editor.cropping.rect;
  const coversImage = rect.w >= imageSize.w - 1 && rect.h >= imageSize.h - 1;
  const handle = hitHandle({ type: 'rect', ...rect }, p);
  ui.overlay.style.cursor = handle
    ? HANDLE_CURSORS[handle.id]
    : !coversImage && pointInBounds(p, rect, 0) ? 'move' : 'crosshair';
}

/** Dim outside the crop box, white frame, rule-of-thirds guides, handles, size. */
function drawCropOverlay(c) {
  const r = editor.cropping.rect;
  const px = 1 / displayScale(); // one screen pixel, in image pixels
  c.save();

  c.fillStyle = 'rgba(15, 17, 26, .55)';
  c.beginPath();
  c.rect(0, 0, imageSize.w, imageSize.h);
  c.rect(r.x, r.y, r.w, r.h);
  c.fill('evenodd');

  c.strokeStyle = 'rgba(255, 255, 255, .45)';
  c.lineWidth = px;
  c.beginPath();
  for (const t of [1 / 3, 2 / 3]) {
    c.moveTo(r.x + r.w * t, r.y); c.lineTo(r.x + r.w * t, r.y + r.h);
    c.moveTo(r.x, r.y + r.h * t); c.lineTo(r.x + r.w, r.y + r.h * t);
  }
  c.stroke();

  c.strokeStyle = '#ffffff';
  c.lineWidth = 2 * px;
  c.strokeRect(r.x, r.y, r.w, r.h);

  const size = 10 * px;
  c.fillStyle = '#ffffff';
  c.strokeStyle = ACCENT;
  c.lineWidth = 1.5 * px;
  for (const h of getHandles({ type: 'rect', ...r })) {
    c.beginPath();
    c.rect(h.x - size / 2, h.y - size / 2, size, size);
    c.fill();
    c.stroke();
  }

  // Size label, above the box (or just inside it near the top edge).
  const label = `${Math.round(r.w)} × ${Math.round(r.h)}`;
  c.font = `600 ${12 * px}px ${FONT_FAMILY}`;
  const lw = c.measureText(label).width + 12 * px;
  const lh = 20 * px;
  const lx = r.x;
  const ly = r.y - lh - 6 * px >= 0 ? r.y - lh - 6 * px : r.y + 6 * px;
  c.fillStyle = ACCENT;
  c.beginPath();
  c.roundRect(lx + (ly > r.y ? 6 * px : 0), ly, lw, lh, 4 * px);
  c.fill();
  c.fillStyle = '#ffffff';
  c.textBaseline = 'middle';
  c.fillText(label, lx + (ly > r.y ? 12 * px : 6 * px), ly + lh / 2);

  c.restore();
}

/* ================================================================== */
/* Persistence                                                         */
/* ================================================================== */

async function loadAnnotations() {
  if (!captureId) return;
  const key = ANNOTATIONS_KEY_PREFIX + captureId;
  const { [key]: saved } = await chrome.storage.local.get(key);
  if (Array.isArray(saved?.shapes)) {
    editor.shapes = saved.shapes;
    editor.nextId = saved.shapes.reduce((max, s) => Math.max(max, s.id), 0) + 1;
  }
  if (saved?.crop) editor.crop = saved.crop;
}

let saveTimer = null;
function saveAnnotationsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveAnnotations, 300);
}

async function saveAnnotations() {
  clearTimeout(saveTimer);
  if (!captureId) return;
  const key = ANNOTATIONS_KEY_PREFIX + captureId;
  try {
    if (editor.shapes.length || editor.crop) {
      await chrome.storage.local.set({ [key]: { version: 2, shapes: editor.shapes, crop: editor.crop } });
    } else {
      await chrome.storage.local.remove(key);
    }
  } catch (err) {
    console.warn('[Snap Capture] could not save annotations:', err);
  }
}

/** Remember the last colour and size between captures. */
async function loadPrefs() {
  const { [PREFS_KEY]: prefs } = await chrome.storage.local.get(PREFS_KEY);
  if (prefs?.color) editor.color = prefs.color;
  if (prefs?.size) editor.size = clamp(prefs.size, 1, 20);
  ui.colorInput.value = editor.color;
  ui.sizeInput.value = editor.size;
  ui.sizeValue.textContent = editor.size;
  syncSwatches();
}

function savePrefs() {
  chrome.storage.local.set({ [PREFS_KEY]: { color: editor.color, size: editor.size } }).catch(() => {});
}

/* ================================================================== */
/* Keyboard shortcuts                                                  */
/* ================================================================== */

const TOOL_KEYS = { v: 'select', p: 'pen', r: 'rect', o: 'ellipse', a: 'arrow', t: 'text' };

function onKeyDown(e) {
  if (!capture) return;
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;

  if (mod && key === 's') { e.preventDefault(); saveImage(); return; }

  // Leave typing in inputs alone, and let Enter/Space activate focused buttons.
  if (e.target.closest('input, textarea')) return;
  if (e.target.closest('button') && (key === 'enter' || key === ' ')) return;

  // Undo / redo work in and out of edit mode (e.g. Ctrl+Z to undo a crop).
  if (mod && key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && key === 'y') { e.preventDefault(); redo(); return; }

  if (!editor.active) {
    if (key === 'e' && !mod && !e.altKey) setEditMode(true);
    else if (key === 'c' && !mod && !e.altKey) enterCropMode();
    return;
  }

  if (mod || e.altKey) return;

  // Crop mode: Enter applies, Esc cancels, C toggles off; other keys are paused.
  if (editor.cropping) {
    if (key === 'enter') { e.preventDefault(); applyCrop(); }
    else if (key === 'escape' || key === 'c') { e.preventDefault(); cancelCrop(); }
    return;
  }
  if (key === 'c') { enterCropMode(); return; }

  const selected = getSelected();
  if ((key === 'delete' || key === 'backspace') && selected) { e.preventDefault(); deleteSelected(); return; }
  if (key === 'escape') { selected ? select(null) : setEditMode(false); return; }
  if (key === 'enter' && selected?.type === 'text') { e.preventDefault(); startTextEdit(selected, false); return; }

  const nudge = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[key];
  if (nudge && selected) {
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) / displayScale();
    beginChange();
    moveShape(selected, clone(selected), nudge[0] * step, nudge[1] * step);
    commitChange();
    return;
  }

  if (TOOL_KEYS[key]) setTool(TOOL_KEYS[key]);
}

/* ================================================================== */
/* Misc helpers                                                        */
/* ================================================================== */

async function closeThisTab() {
  const tab = await chrome.tabs.getCurrent();
  if (tab) chrome.tabs.remove(tab.id);
}

function showMessage(text, { error = false, spinner = false, closable = false } = {}) {
  ui.wrap.hidden = true;
  ui.message.hidden = false;
  ui.message.classList.toggle('error', error);
  ui.messageText.textContent = text;
  ui.spinner.hidden = !spinner;
  ui.closeBtn.hidden = !closable;
  if (error || closable) ui.meta.textContent = error ? 'Something went wrong' : 'No capture';
}

let toastTimer = null;
function showToast(text, duration = 2600) {
  ui.toast.textContent = text;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), duration);
}

/** e.g. screenshot_2026-11-27_14-03-22.png */
function buildFilename(timestamp = Date.now()) {
  const d = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return `screenshot_${date}_${time}.png`;
}

function formatTime(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function distToSegment(p, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq ? clamp(((p.x - ax) * dx + (p.y - ay) * dy) / lenSq, 0, 1) : 0;
  return Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
}

function pointInBounds(p, b, pad) {
  return p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;
}

function clone(obj) { return JSON.parse(JSON.stringify(obj)); }
function clamp(v, min, max) { return Math.min(Math.max(v, min), max); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out')), ms)),
  ]);
}
