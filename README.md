# AeroCapture — Production-Grade Full-Page Screenshot Extension (MV3)

Pixel-perfect, full-page screenshots of dynamic landing pages — handles **scroll-reveal, lazy-load, fade-in animations**, sticky navbars, and stitches into **PNG / single-page PDF / paginated A4 PDF**.

Built per spec: Manifest V3, Side Panel UI, Background Service Worker + `chrome.tabs.captureVisibleTab`, Offscreen Canvas compositing, Content Script for scroll & sticky detection.

---

## Architecture (Manifest V3 — correct, not hand-wavy)

- **manifest.json** permissions: `activeTab`, `scripting`, `downloads`, `storage`, `offscreen`, `sidePanel` + `host_permissions: <all_urls>` (sidePanel required to use chrome.sidePanel API).
- **UI surface: Chrome Side Panel** (`chrome.sidePanel`) — not a popup (popups die on focus loss, capture takes seconds/minutes).
- **Background: Service Worker** (`src/background/serviceWorker.ts`) orchestrates capture loop and calls `chrome.tabs.captureVisibleTab` (only callable from background).
- **Canvas/Stitching: Offscreen Document** (`src/offscreen/offscreen.html/ts`) — service workers have no DOM/Canvas. Frame data URIs passed via `chrome.runtime.sendMessage`.
- **Content Script** (`src/content/content.ts`) injected programmatically to measure page/viewport/DPR, perform `scrollTo({behavior:'instant'})`, hide fixed/sticky, detect animation completion.

### File Structure
```
public/
  manifest.json          # MV3 manifest (side_panel, permissions, CSP)
  icons/icon-{16,48,128}.png
src/
  shared/
    types.ts             # Strict TS contracts for all message passing
    constants.ts         # Limits, filename, tooltips
    utils.ts             # sleep, restricted URL check, frame estimation
  background/
    serviceWorker.ts     # Orchestration, rate-limit, zoom reset, guards
  content/
    content.ts           # Measuring, scroll, sticky hide, smart wait
  offscreen/
    offscreen.html       # Minimal host for canvas
    offscreen.ts         # Stitching, overlap-crop math, jsPDF fallback
  sidepanel/
    sidepanel.html       # 400-420px wide SaaS UI
    sidepanel.ts         # Controls, progress, preview, clipboard, onboarding
    style.css            # Tailwind + custom slider/toggle/glow
dist/                    # Built extension (load this in chrome://extensions)
vite.config.ts           # Multi-entry + HTML to root mover
tailwind.config.js
postcss.config.js
```

---

## Capture Pipeline (critical correctness)

### a) Pre-flight
- Reset zoom via `chrome.tabs.setZoom(tabId,1)` (100%).
- Measure `document.body.scrollHeight`, `window.innerHeight`, `window.innerWidth`, `devicePixelRatio`.
- Detect all `position: fixed|sticky` via `getComputedStyle`; store originals, hide with `visibility:hidden !important` during all frames **except first** to prevent duplicated navbars/CTAs/banners. Restore after.
- Inject style `#aerocapture-scrollbar-hide` to set `overflow:hidden` and hide scrollbars (`::-webkit-scrollbar{display:none}`).

### b) Scroll loop (rate-limited)
- Compute exact scroll positions: `0, stepSize, 2*stepSize… totalHeight-viewportHeight (bottom)`.
- Scroll using `window.scrollTo({top, behavior:'instant'})` — never smooth.
- **Hybrid wait**:
  - Base delay slider 200–2000ms.
  - Smart Wait (optional): `MutationObserver` (childList/subtree/attributes) + `transitionend/animationend` listeners, debounce 120ms quiet → stable, max timeout = baseDelay, resolves early. Documented in content.ts.
- **Lazy Load Safe Mode**: pre-pass scroll-through if enabled — scroll down in `viewport*0.75` steps with 80ms pause, dispatch `scroll` event to trigger IntersectionObserver, then back to top.
- Capture via `chrome.tabs.captureVisibleTab({format:'png'})` with **rate limit enforcement**: track `lastCaptureTime`, sleep if <500ms elapsed (~2/sec). Retry once after 600ms, then flag frame as failed with side-panel error + "Retake" hint.
- Track `scrollTop` per frame; ETA via `avgFrameTime * remaining`.

### c) Stitching (offscreen document)
- Composite onto single canvas:
  ```ts
  finalWidth  = viewportWidth  * dpr * exportScale
  finalHeight = totalHeight    * dpr * exportScale
  ```
  Export scale independent of DPR but multiplied for max sharpness; commented in code.
- **Overlap cropping (final step)** per spec:
  ```ts
  overlapCSS = prevScrollTop + prevHeight - lastScrollTop
  if (overlapCSS>0) {
    sourceY += overlapCSS*dpr
    destY   += overlapCSS*dpr*exportScale
    // crop height
  }
  ```
  Bottom excess also cropped to `totalHeight`.
- **Limits guard**: if `height>32767` or `width*height>268M`, set `exceedsLimits=true`, `fallbackToPdf=true`, warn UI, still try encode but fallback to paginated PDF.

### d) Export
- PNG: `canvas.toDataURL('image/png')` / `toBlob` lossless.
- PDF: `jsPDF` bundled via npm (no CDN, CSP compliant).
  - Single: `new jsPDF({unit:'px', format:[width,height]})` + `addImage`.
  - Paginated A4: slice canvas into `pageHeight` chunks (`sliceHeightPx = pageHeight/imgHeight*img.height`), each slice added to new PDF page.
- Filename: `{domain}_{yyyyMMdd_HHmm}.png/pdf` via `generateFilename`.
- Clipboard: side panel fetches blob from dataUrl, `new ClipboardItem({blob.type:blob})`, `navigator.clipboard.write`.

### e) Error handling
- `chrome.tabs.onRemoved` / `onUpdated` — abort if active tab closed/navigated, restore sticky & zoom.
- Retry once per frame, toast.
- Memory guard: `estimatedFrames = ceil((totalHeight - viewportHeight)/stepSize)+1`; if >40, send `CONFIRMATION_REQUIRED`, side panel shows modal, user confirms via `CONFIRM_LARGE_CAPTURE`.

---

## UI/UX (premium SaaS)

- Side Panel 400–420px, dark `slate-900`, emerald `emerald-500`, `zinc-400`.
- Header wordmark + theme toggle + settings gear (inline drawer).
- Hero: glowing `Start Capture` with pulse animation (`btn-glow`), disabled + tooltip if restricted.
- Controls persisted via `chrome.storage.local`:
  - Step Size 200–1000px slider live label
  - Animation Delay 200–2000ms + Smart Wait toggle
  - Lazy Load Safe Mode toggle
  - Hide Sticky toggle (on by default + tooltip)
  - Output format segmented control PNG / PDF Single / PDF Paginated
  - Export scale 1x/2x/3x
- Capturing State: circular SVG progress ring `Frame 4 of 12`, thumbnail strip last 2–3, ETA from measured timing, Cancel button restores sticky/scroll.
- Post-Capture Preview: stitched image with pan (pointer drag) + zoom (wheel ctrl/meta + buttons), stats `frames • MP`, primary buttons Download PNG/PDF, Copy, secondary Retake/Discard, limit fallback notice.
- Toasts auto-dismiss, keyboard nav, focus rings, ARIA labels, WCAG AA contrast.
- First-run 3-step onboarding tooltip sequence explaining sliders/toggles.

---

## Tech Stack

- **Vite + TypeScript** vanilla (no React) — multi-entry build, `base:'./'` for extension URLs.
- **Tailwind CSS** compiled at build time (no CDN) — custom toggle, slider, glow.
- **jsPDF** bundled via npm (`jspdf@2.5.1`) for CSP.
- `chrome.storage.local` for settings, `chrome.downloads` for files.
- Strict TS types for all messaging.

---

## Build & Load

```bash
npm install
npm run build   # -> dist/
npm run type-check
```

Load in Chrome:

1. `chrome://extensions` → Developer mode ON
2. Load unpacked → select `dist/` folder
3. Click extension icon → Side Panel opens (or Ctrl+Shift+? side panel)
4. Navigate to a long landing page with sticky nav + animations (e.g. stripe.com, framer sites, webflow showcase)
5. Set Step 600-800px, Delay 600ms, enable Smart Wait + Lazy Safe + Hide Sticky, choose 2x PNG
6. Start Capture → watch progress ring, thumbnails, cancel if needed
7. Preview → zoom/pan, Download PNG/PDF, Copy to Clipboard

---

## Testing Checklist (against long single-page site)

- [ ] Sticky nav appears only in first frame, not duplicated
- [ ] Lazy images loaded before final stitch (pre-pass)
- [ ] Fade-in sections captured after animation settles (Smart Wait)
- [ ] Final overlap cropped, no duplicate stripe
- [ ] Extremely long page (>40 frames) shows confirmation
- [ ] Canvas limit exceeded → warns + suggests PDF paginated
- [ ] Cancel restores original scroll + sticky + zoom
- [ ] Copy to clipboard works
- [ ] PDF single + paginated both valid

---

## CSP & MV3 Notes

- No remote code, no `eval`, no CDN — all bundled.
- Offscreen document uses `DOM_PARSER` reason (canvas needs DOM).
- `content_security_policy.extension_pages: script-src 'self'`.

---

## License

MIT — personal portfolio / demo.
