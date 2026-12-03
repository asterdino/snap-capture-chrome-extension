<div align="center">

<img src="icons/camera-128.png" alt="Snap Capture icon" width="112" height="112">

# Snap Capture - Chrome Extension

**A lightweight Chrome extension to capture, annotate and record your screen.**

Screenshots of the visible page, a selected area, the full page or your whole screen,
an editor to mark them up, and video recording of a tab or your desktop, all in one small, fast extension.

![Version 1.2.1](https://img.shields.io/badge/version-1.2.1-2A3BFF)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-2A3BFF)
![Vanilla JS](https://img.shields.io/badge/Vanilla-JavaScript-F7DF1E?logo=javascript&logoColor=black)
![No build step](https://img.shields.io/badge/build-none-success)
![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-4285F4?logo=googlechrome&logoColor=white)

</div>

---

## ✨ Features

### 📸 Screenshots
| Mode | What it captures |
| --- | --- |
| **Visible Page** | Exactly what you can see in the current tab |
| **Selected Area** | Drag a rectangle anywhere on the page |
| **Full Page** | The whole page, top to bottom, rendered in **one pass** like Firefox's screenshot: no seams, no repeated sticky headers |
| **Full Screen** | Your entire monitor, or any single window |

### ✏️ Editor
Every capture opens straight into the editor, with the annotation tools ready and a **Save PNG** button.

- **Tools:** pencil, rectangle, circle, arrow and text
- **Style:** colour swatches plus a custom picker, and a size slider
- **Fully editable:** move, resize, recolour or retype any annotation at any time, even after reopening the tab
- **Crop:** frame just the part you need. It's non-destructive, so you can re-crop or undo back to the original at any time
- **Undo / redo** for every change, including crops, plus delete and fit-to-window or 100% zoom
- **Save PNG** merges your annotations into a full-resolution image

### 🎥 Video recording
- **Record Tab** or **Record Desktop** (whole screen or a single window)
- **Record mic sound** and **Record tab sound / desktop sound**, mixed into one audio track
- Optional **3-second countdown**, plus **pause / resume**
- **MP4** (H.264 + AAC) at full screen resolution, 30 fps
- Preview the recording, then **Save MP4** or discard it

### 🪶 Lightweight by design
Nothing runs in the background when you're not using it. There are no content scripts on your pages and no background timers; the recorder window only exists while you record.

---

## 🚀 Installation

Snap Capture has no build step. You load the folder straight into Chrome.

1. **Download** this repository: click **Code → Download ZIP** and unzip it, or clone it:
   ```bash
   git clone https://github.com/asterdino/snap-capture-chrome-extension.git
   ```
2. Open **`chrome://extensions`** in Chrome.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the downloaded folder (the one that contains `manifest.json`).
5. Click the 🧩 puzzle icon in the toolbar and **pin** Snap Capture.

> **Updating:** after pulling new changes, click ↻ on the extension's card in `chrome://extensions`.

---

## 📖 Usage

Click the **Snap Capture** icon in your toolbar to open the menu.

### Take a screenshot
| Action | How |
| --- | --- |
| Visible Page | Click it, or press <kbd>1</kbd> |
| Selected Area | Press <kbd>2</kbd>, then drag on the page. <kbd>Esc</kbd> or right-click cancels |
| Full Page | Press <kbd>3</kbd> and wait a few seconds while images load. Chrome briefly shows a yellow *"started debugging this browser"* bar; that's expected |
| Full Screen | Press <kbd>4</kbd>, then choose a screen or window |

The capture opens in the editor in a new tab. Annotate it if you like, then click **Save PNG**.

### Annotate in the editor
1. The toolbar is ready as soon as the editor opens. It starts on **Select**, so a stray click won't draw anything.
2. Pick a tool and draw on the image.
3. To change something later, switch to **Select** (<kbd>V</kbd>) and click it:
   - **Drag** to move it
   - **Drag a handle** to resize it
   - **Double-click** text to retype it
   - Choose a **colour or size** to restyle it
4. Click **Save PNG**. Your annotations are flattened into the downloaded image.

### Crop
1. Click the **Crop** button (it sits on its own, after the drawing tools) or press <kbd>C</kbd>. A glowing frame shows that crop mode is on.
2. Drag on the image to draw the crop box. Drag its handles to resize it, or drag inside it to move it.
3. Click **Apply crop** (or press <kbd>Enter</kbd>). **Cancel** (<kbd>Esc</kbd>) leaves without changes, and **Reset** returns the box to the full image.
4. Save PNG comes back, and it now saves only the cropped area, with your annotations.

Changed your mind? Press <kbd>Ctrl</kbd> + <kbd>Z</kbd> to step back one change at a time, all the way to the original screenshot.

<details>
<summary><b>Editor keyboard shortcuts</b></summary>

| Key | Action |
| --- | --- |
| <kbd>C</kbd> | Crop (<kbd>Enter</kbd> applies, <kbd>Esc</kbd> cancels) |
| <kbd>V</kbd> <kbd>P</kbd> <kbd>R</kbd> <kbd>O</kbd> <kbd>A</kbd> <kbd>T</kbd> | Select, Pencil, Rectangle, Circle, Arrow, Text |
| <kbd>Shift</kbd> + drag | Perfect square / circle, or snap an arrow to 45° |
| <kbd>Ctrl</kbd> + <kbd>Z</kbd> | Undo (also undoes crops) |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> / <kbd>Ctrl</kbd> + <kbd>Y</kbd> | Redo |
| <kbd>Delete</kbd> | Delete the selected annotation |
| Arrow keys | Nudge the selection (<kbd>Shift</kbd> for 10 px) |
| <kbd>Enter</kbd> | Edit the selected text |
| <kbd>Esc</kbd> | Deselect |
| <kbd>Ctrl</kbd> + <kbd>S</kbd> | Save PNG |

While typing text: <kbd>Enter</kbd> confirms, <kbd>Shift</kbd> + <kbd>Enter</kbd> adds a new line, and <kbd>Esc</kbd> cancels.
</details>

### Record a video
1. Click **Record Video** (or press <kbd>5</kbd>).
2. Choose **Record Tab** or **Record Desktop**.
3. Turn on the sound you want: **mic**, and **tab** or **desktop** sound.
4. Click **Start recording**.
   - **Desktop:** pick a screen or window. To include system sound, tick **"Share system audio"** in Chrome's picker.
5. To stop, use any of these:
   - the **Snap Capture toolbar icon**, which shows a red **REC** badge with Pause and Stop
   - the small recorder window
   - Chrome's own **"Stop sharing"** bar
6. Preview the video and click **Save MP4**.

---

## 🔒 Permissions & privacy

Everything happens **locally in your browser**. Nothing is uploaded, and there's no tracking or analytics.

| Permission | Why it's needed |
| --- | --- |
| `activeTab` | Capture the tab you're on, only when you click the extension |
| `scripting` | Show the area-selection overlay |
| `debugger` | Render the whole page in one pass for Full Page. Attached only during that capture (a few seconds), then released |
| `desktopCapture` | Full Screen screenshots and desktop recording |
| `tabCapture` | Recording a tab's video and sound |
| `storage`, `unlimitedStorage` | Keep your recent captures and annotations so the editor can reopen them |

Only your **10 most recent captures** are kept; older ones are removed automatically.

### Incognito
Snap Capture works in incognito once you allow it: `chrome://extensions` → Snap Capture → **Details** → **Allow in Incognito**.
In incognito, the editor and recorder open inside the incognito window. Screenshots taken there are **deleted automatically** when you close your last incognito window, or at the next browser start as a fallback.

---

## ⚠️ Known limitations

- Chrome doesn't allow extensions on `chrome://` pages or the Chrome Web Store, so Selected Area, Full Page and Record Tab are disabled there.
- Full Page captures the main page. Apps that scroll inside an inner panel (dashboards, chat apps) only show that panel's visible part.
- Full Page shows Chrome's yellow *"started debugging this browser"* bar for the few seconds of the capture. Chrome doesn't let extensions hide it. It won't start if another extension is already debugging the tab.
- Very tall pages are trimmed at Chrome's maximum canvas size (about 32,000 px).
- **Desktop sound** works on Windows and ChromeOS; macOS doesn't let Chrome capture system audio.
- Recordings are held in memory until saved. Very long recordings at high resolution use a lot of RAM (roughly 3–4 GB per hour at 1080p).
- MP4 recording needs a recent Chrome version; older versions fall back to WebM automatically.

---

## 🗂️ Project structure

```
snap-capture/
├── manifest.json     Extension manifest (MV3)
├── background.js     Service worker: captures, crops, renders full pages, starts recordings
├── content.js        Injected on demand: area-selection overlay
├── popup.html/.js    Toolbar menu and recording settings
├── editor.html/.js   Screenshot viewer, annotation editor and PNG export
├── recorder.html/.js Recorder window: capture, audio mixing, MP4 encoding and preview
└── icons/            Extension icons (camera.svg is the source)
```

Built with plain HTML, CSS and JavaScript: no frameworks, no dependencies, no build tools.
