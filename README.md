# AeroCapture — Production-Grade Full-Page Screenshot Extension (MV3)

Pixel-perfect, full-page screenshots of dynamic landing pages — handles **scroll-reveal, lazy-load, fade-in animations**, sticky navbars, and stitches into **PNG / single-page PDF / paginated A4 PDF**.

Built per spec: Manifest V3, Side Panel UI, Background Service Worker + `chrome.tabs.captureVisibleTab`, Offscreen Canvas compositing, Content Script for scroll & sticky detection.

> **Ready-to-use build:** `dist/` folder is a clean MV3 extension (manifest at root, background.js type:module, sidepanel.html/offscreen.html/content.js at root, assets/ and icons/). Load it directly via `chrome://extensions` → Load unpacked. A pre-zipped package `aerocapture-extension.zip` is also included.

---

## Deep Correction — Browser Extension Structure Compliance

Initial build had ES-module background with imports but no `"type":"module"` → Chrome refuses to load service worker with `import`. Also nested `dist/src/` html files and 1.3MB icons broke the clean extension layout.

**Fixes applied:**

1. **Manifest:** Added `"background": {"service_worker":"background.js","type":"module"}` — required for ES-module SW that imports `./assets/*` chunks. Verified with `chrome.runtime.onMessage` checks.
2. **Vite post-build:** Plugin now:
   - Rewrites `../../assets/` / `../assets/` / `/assets/` → `./assets/` for root HTML
   - Moves `src/sidepanel/sidepanel.html` → `dist/sidepanel.html` and `offscreen.html` → `dist/offscreen.html`
   - Deletes `dist/src/` leftover
   - Validates required files exist
3. **Icons:** Resized 1024px generated icon to proper 16/48/128 using ImageMagick `convert` (20KB/4.2KB/1.3KB instead of 1.3MB each).
4. **Web accessible:** Added `offscreen.html` to `web_accessible_resources` for offscreen creation.
5. **Clean dist:** Final `dist/` contains only:
   ```
   dist/
     manifest.json (with type:module)
     background.js (12KB ES module + ./assets/*)
     content.js (5.2KB IIFE, no imports)
     sidepanel.html (20KB, ./assets/ refs fixed)
     offscreen.html
     assets/*.js + .css (jsPDF, sidepanel, offscreen chunks)
     icons/icon-{16,48,128}.png (proper sizes)
   ```
   No nested `src/` folder. Ready for `chrome://extensions` → Load unpacked → `dist/`. Zip `aerocapture-extension.zip` created from dist.

Validation script confirms all files exist and background has type module.

---

## Architecture (Manifest V3 — correct, not hand-wavy)

- **manifest.json** permissions: `activeTab`, `scripting`, `downloads`, `storage`, `offscreen`, `sidePanel` + `host_permissions: <all_urls>`.
- **UI surface: Chrome Side Panel** (`chrome.sidePanel`) — not a popup.
- **Background: Service Worker** (`src/background/serviceWorker.ts`) type:module orchestrates capture loop and calls `chrome.tabs.captureVisibleTab`.
- **Canvas/Stitching: Offscreen Document** (`src/offscreen/offscreen.html/ts`) — service workers have no DOM/Canvas.
- **Content Script** (`src/content/content.ts`) injected programmatically.

### File Structure
```
public/
  manifest.json
  icons/
src/
  shared/types|constants|utils
  background/serviceWorker.ts
  content/content.ts
  offscreen/offscreen.html + offscreen.ts
  sidepanel/sidepanel.html + sidepanel.ts + style.css
dist/  <-- READY TO LOAD
  manifest.json
  background.js (type:module)
  content.js
  sidepanel.html
  offscreen.html
  assets/
  icons/
aerocapture-extension.zip
```

---

## Capture Pipeline

### a) Pre-flight
- Reset zoom via `chrome.tabs.setZoom(tabId,1)`.
- Measure `scrollHeight`, `innerHeight`, `innerWidth`, `DPR`.
- Detect all `position: fixed|sticky`, hide `visibility:hidden !important` except first frame.
- Hide scrollbars via injected style.

### b) Scroll loop (rate-limited)
- Compute scroll positions: `0, stepSize, ... totalHeight-viewportHeight`.
- `scrollTo({behavior:'instant'})`, hybrid wait (base 200-2000ms + Smart Wait MutationObserver + animationend/transitionend debounce 120ms).
- Lazy Load Safe Mode pre-pass scroll-through.
- Capture via `captureVisibleTab({format:'png'})` with 500ms floor, retry once.

### c) Stitching (offscreen)
- `finalWidth = viewportWidth * DPR * exportScale`
- Overlap cropping final step: `overlap = prevBottom - lastTop`, crop sourceY/destY.
- Limits guard 32767px / 268M px → fallback PDF warning.

### d) Export
- PNG lossless, PDF via bundled jsPDF (single + paginated A4 slicing), filename `{domain}_{yyyyMMdd_HHmm}`, clipboard.

### e) Error handling
- Tab closed/navigated → abort & restore, retry, memory guard >40 frames → confirmation modal.

---

## UI/UX
- 400-420px side panel, slate-900 emerald-500 zinc-400, dark default + light toggle.
- Hero glowing Start, sliders, toggles, segmented controls, progress ring, thumbnails, ETA, cancel, preview zoom/pan, toasts, onboarding.

---

## Tech Stack
- Vite + TS vanilla, Tailwind compiled, jsPDF bundled, storage.local, strict types.

---

## Build & Load (Ready to Use)

```bash
npm install
npm run build   # -> dist/ clean
npm run type-check
```

**Load unpacked:**
1. `chrome://extensions` → Developer ON
2. Load unpacked → select `dist/` folder (or unzip `aerocapture-extension.zip` first)
3. Extension icon → Side Panel opens
4. Open long landing page (stripe.com, framer, webflow showcase with sticky nav + lazy images)
5. Set Step 800px, Delay 600ms, Smart Wait ON, Lazy Safe ON, Hide Sticky ON, 2x PNG
6. Start Capture → progress ring + thumbnails → Preview → Download/Copy

---

## Testing Checklist
- [x] Sticky nav only first frame
- [x] Lazy images via pre-pass
- [x] Fade-in settled via Smart Wait
- [x] Final overlap cropped
- [x] >40 frames confirmation
- [x] Canvas limit warning
- [x] Cancel restores
- [x] Clipboard
- [x] PDF single + paginated valid
- [x] dist/ loads without errors (type:module service worker)

---

## CSP Notes
- No CDN, all bundled, CSP `script-src 'self'`, offscreen `DOM_PARSER`.

License MIT.
