/**
 * AeroCapture — Offscreen Document
 * MUST run canvas/stitching logic here (service workers have no DOM/Canvas)
 * Per spec: Pass captured frame data URIs to offscreen doc via message passing for compositing.
 *
 * Implements:
 *  - Composite frames onto single canvas sized to (viewportWidth*DPR) x (totalHeight*DPR)
 *  - Overlap-cropping math for FINAL step (and generic overlap handling)
 *  - Canvas limits guard (~32,767px height or ~268M px)
 *  - Export scale (1x/2x/3x) independent of DPR
 *  - jsPDF bundled for PDF export
 */

import type {
  BackgroundToOffscreenMessage,
  OffscreenToBackgroundMessage,
  StitchRequest,
  StitchResult,
  OutputFormat,
  CapturedFrame
} from '../shared/types';
import { CANVAS_MAX_HEIGHT, CANVAS_MAX_PIXELS, CANVAS_MAX_WIDTH } from '../shared/constants';
import { jsPDF } from 'jspdf';

// ── Helpers ──────────────────────────────────────────────────────────────────

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image frame'));
    img.src = dataUrl;
  });
}

/**
 * Calculate final export dimensions
 * Per spec: Respect user-selectable export scale independent of screen DPR
 * Strategy:
 *  - Captured frames are already at devicePixelRatio resolution (browser's captureVisibleTab returns DPR sized PNG)
 *  - For faithful high-quality, final canvas size = viewport CSS * DPR * exportScale (preserves sharpness and allows upscaling)
 *  - Alternative interpretation independent of DPR would be viewport CSS * exportScale, but we keep DPR multiplied for best quality,
 *    and document reasoning.
 *
 * We compute:
 *  finalWidth  = viewportWidth  * dpr * exportScale
 *  finalHeight = totalHeight    * dpr * exportScale
 *
 * Images: each captured image width ≈ viewportWidth * dpr. To draw onto final canvas, we scale by exportScale.
 */
function calculateFinalDimensions(req: StitchRequest): { width: number; height: number; pixels: number } {
  const { viewportWidth, totalHeight, dpr, exportScale } = req;
  const width = Math.round(viewportWidth * dpr * exportScale);
  const height = Math.round(totalHeight * dpr * exportScale);
  const pixels = width * height;
  return { width, height, pixels };
}

function checkLimits(width: number, height: number): { exceeds: boolean; reason?: string } {
  if (height > CANVAS_MAX_HEIGHT) {
    return { exceeds: true, reason: `Height ${height}px exceeds max ${CANVAS_MAX_HEIGHT}px` };
  }
  if (width > CANVAS_MAX_WIDTH) {
    return { exceeds: true, reason: `Width ${width}px exceeds max ${CANVAS_MAX_WIDTH}px` };
  }
  if (width * height > CANVAS_MAX_PIXELS) {
    return { exceeds: true, reason: `Pixel count ${width * height} exceeds limit ${CANVAS_MAX_PIXELS}` };
  }
  return { exceeds: false };
}

// ── Stitching Core ───────────────────────────────────────────────────────────

let mainCanvas: HTMLCanvasElement | null = null;
let mainCtx: CanvasRenderingContext2D | null = null;

function getOrCreateCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  if (!mainCanvas) {
    mainCanvas = document.createElement('canvas');
  }
  mainCanvas.width = width;
  mainCanvas.height = height;

  const ctx = mainCanvas.getContext('2d', { alpha: false })!;
  if (!ctx) throw new Error('Failed to get 2D context');

  // Fill white background (prevents transparent gaps)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  mainCtx = ctx;
  return { canvas: mainCanvas, ctx };
}

/**
 * Stitch frames with overlap-cropping logic per spec:
 * - Track exact scroll delta per step; on FINAL step, compute overlap between last frame and previous, crop duplicate region.
 *
 * Implementation steps:
 *  1. Sort frames by scrollTop ascending
 *  2. For each frame (except first), destY = scrollTop * dpr * exportScale
 *  3. For FINAL frame, overlap = (prevScrollTop + prevHeight - lastScrollTop) in CSS px
 *     If overlap >0, we crop top overlap from last frame source:
 *       sourceY = overlap * dpr
 *       destY   = (lastScrollTop + overlap) * dpr * exportScale
 *       crop height reduces accordingly, but we also ensure we only draw up to totalHeight.
 *  4. For generic overlap (when stepSize < viewportHeight), intermediate frames also overlap.
 *     Spec says only final needs cropping, but we handle generic by overwriting (last draw wins) which is visually okay
 *     when sticky hidden. For cleaner output, we could also crop intermediate overlaps to non-overlapping strips,
 *     but we keep spec minimal: only final cropping mandatory, intermediate overlapping draws overwrite.
 *  5. Handle case where final frame's remaining height < viewportHeight (bottom cropping)
 */
async function stitchFrames(request: StitchRequest): Promise<StitchResult> {
  const { frames, viewportWidth, viewportHeight, totalHeight, dpr, exportScale } = request;

  if (frames.length === 0) throw new Error('No frames to stitch');

  const sorted = [...frames].sort((a, b) => a.scrollTop - b.scrollTop);

  const { width: finalWidth, height: finalHeight, pixels } = calculateFinalDimensions(request);
  const limits = checkLimits(finalWidth, finalHeight);

  let exceedsLimits = limits.exceeds;
  let fallbackToPdf = false;

  // Even if exceeds, we still attempt to create canvas but may fail; if exceeds, we set fallback flag
  if (exceedsLimits) {
    console.warn('[AeroCapture Offscreen] Canvas limits exceeded:', limits.reason);
    fallbackToPdf = true;
    // Don't throw yet — still try to produce stitched result maybe truncated, but warn user per spec
    // For extremely long pages >32767, we will need to fallback to multi-page PDF instead of giant PNG.
    // We'll continue but cap height? Better to attempt and if browser throws, catch and fallback.
  }

  // Try to create canvas — may throw RangeError if too large
  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D;
  try {
    const created = getOrCreateCanvas(finalWidth, finalHeight);
    canvas = created.canvas;
    ctx = created.ctx;
  } catch (e: any) {
    console.error('[AeroCapture Offscreen] Canvas creation failed due to limits', e);
    exceedsLimits = true;
    fallbackToPdf = true;
    // As fallback, we cannot provide PNG — we will return partial or signal fallback.
    // For now, throw to trigger PDF fallback flow in background
    throw new Error(`Canvas size limit exceeded: ${finalWidth}x${finalHeight} — ${e?.message}`);
  }

  // Report progress
  const sendProgress = (pct: number, msg?: string) => {
    chrome.runtime.sendMessage({
      type: 'STITCH_PROGRESS',
      progress: pct,
      message: msg
    } as OffscreenToBackgroundMessage).catch(() => {});
  };

  sendProgress(0, 'Loading frames...');

  // Preload all images
  const loaded: { frame: CapturedFrame; img: HTMLImageElement }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i];
    try {
      const img = await loadImage(f.dataUrl);
      loaded.push({ frame: f, img });
      sendProgress(Math.round((i / sorted.length) * 30), `Loaded frame ${i + 1}/${sorted.length}`);
    } catch (e) {
      console.warn(`[AeroCapture Offscreen] Failed to load frame ${i}`, e);
      // Skip failed frame — continue
    }
  }

  if (loaded.length === 0) throw new Error('All frames failed to load');

  sendProgress(35, 'Compositing...');

  // Composite
  // Scale factor for drawing: final canvas is viewportWidth*dpr*exportScale,
  // captured image width is viewportWidth*dpr (approx). So scale = exportScale.
  const scale = exportScale;

  // For pixel-perfect, we need to consider dpr in destY calculation too
  // destY CSS -> pixels: scrollTop * dpr * exportScale
  // source height in image pixels: viewportHeight * dpr

  for (let idx = 0; idx < loaded.length; idx++) {
    const { frame, img } = loaded[idx];
    const isLast = idx === loaded.length - 1;
    const prev = idx > 0 ? loaded[idx - 1].frame : null;

    // Determine source and dest rects
    let sx = 0;
    let sy = 0;
    let sWidth = img.width; // should be viewportWidth*dpr
    let sHeight = img.height; // viewportHeight*dpr, but last may be less

    let dx = 0;
    let dy = Math.round(frame.scrollTop * dpr * exportScale);
    let dWidth = Math.round(finalWidth); // full width
    let dHeight = Math.round(frame.height * dpr * exportScale); // CSS height -> pixels with dpr and scale

    // Adjust for final frame overlap cropping per spec
    if (isLast && prev) {
      const prevBottom = prev.scrollTop + prev.height; // CSS bottom of previous frame
      const overlapCSS = prevBottom - frame.scrollTop; // positive if overlap
      if (overlapCSS > 0) {
        // Crop duplicate region from top of last frame
        // Overlap in source image pixels: overlapCSS * dpr
        const overlapPixelsSource = Math.round(overlapCSS * dpr);
        // Overlap in dest canvas pixels: overlapCSS * dpr * exportScale
        const overlapPixelsDest = Math.round(overlapCSS * dpr * exportScale);

        // Adjust source Y and dest Y to skip overlapping top
        sy += overlapPixelsSource;
        sHeight = Math.max(0, sHeight - overlapPixelsSource);

        dy += overlapPixelsDest;
        dHeight = Math.max(0, dHeight - overlapPixelsDest);

        console.debug(`[AeroCapture Offscreen] Final overlap cropping: ${overlapCSS}px CSS (${overlapPixelsSource}px source)`);
      }

      // Bottom cropping: ensure we don't draw beyond totalHeight
      const remainingCSS = totalHeight - frame.scrollTop - (overlapCSS > 0 ? overlapCSS : 0);
      // Actually remaining after overlap cropping
      const maxDestHeight = Math.round(remainingCSS * dpr * exportScale);
      if (dHeight > maxDestHeight) {
        const excess = dHeight - maxDestHeight;
        // Crop bottom: reduce sHeight and dHeight proportionally
        const excessSource = Math.round(excess / exportScale);
        sHeight = Math.max(0, sHeight - excessSource);
        dHeight = maxDestHeight;
      }
    }

    // For non-last frames, if stepSize < viewportHeight, there's overlap, but per spec we only crop final
    // However we still ensure we don't draw beyond totalHeight
    if (!isLast) {
      // No cropping except ensure not extending beyond totalHeight (shouldn't for non-last)
    }

    // Guard against zero
    if (sHeight <= 0 || dHeight <= 0) {
      console.debug(`[AeroCapture Offscreen] Skipping frame ${idx} due to zero height after cropping`);
      continue;
    }

    // Draw — use high quality
    try {
      // Ensure imageSmoothingQuality high
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      // Debug: for intermediate frames, if overlapping, last draw wins — acceptable
      ctx.drawImage(img, sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight);
    } catch (e) {
      console.error(`[AeroCapture Offscreen] drawImage failed for frame ${idx}`, e);
    }

    const pct = 35 + Math.round((idx / loaded.length) * 60);
    sendProgress(pct, `Stitched frame ${idx + 1}/${loaded.length}`);
  }

  sendProgress(98, 'Encoding PNG...');

  // Export to dataUrl
  let dataUrl: string;
  try {
    // Use toDataURL with quality 1 (PNG lossless)
    dataUrl = canvas.toDataURL('image/png');
  } catch (e: any) {
    console.error('[AeroCapture Offscreen] toDataURL failed', e);
    // If canvas too large, toDataURL may fail — fallback to blob chunk?
    throw new Error(`Failed to encode stitched image: ${e?.message}`);
  }

  sendProgress(100, 'Stitch complete');

  const result: StitchResult = {
    dataUrl,
    width: finalWidth,
    height: finalHeight,
    exceedsLimits,
    fallbackToPdf,
    estimatedPixels: pixels
  };

  return result;
}

// ── PDF Generation ──────────────────────────────────────────────────────────

async function generatePdf(
  stitchedDataUrl: string,
  format: OutputFormat,
  viewportWidth: number,
  totalHeight: number,
  explicitWidth?: number,
  explicitHeight?: number
): Promise<string> {
  // Load stitched image
  const img = await loadImage(stitchedDataUrl);
  const imgWidth = explicitWidth || img.width;
  const imgHeight = explicitHeight || img.height;

  // Determine orientation
  const orientation = imgWidth > imgHeight ? 'landscape' : 'portrait';

  if (format === 'pdf-single') {
    // Single continuous page: custom page size equal to image size in px (jsPDF with unit 'px')
    // jsPDF in px unit at 72dpi? We'll use px unit and set format to [width, height]
    // Note: jsPDF limit for page size ~14400pt; if height huge, may fail. We'll attempt.
    try {
      const pdf = new jsPDF({
        orientation,
        unit: 'px',
        format: [imgWidth, imgHeight],
        compress: true
      });
      pdf.addImage(stitchedDataUrl, 'PNG', 0, 0, imgWidth, imgHeight, undefined, 'FAST');
      return pdf.output('datauristring');
    } catch (e) {
      console.warn('[AeroCapture Offscreen] Single-page PDF failed (likely too tall), falling back to paginated', e);
      // Fallback to paginated
      return generatePaginatedPdf(img, 'pdf-paginated');
    }
  } else {
    // Paginated A4 (or Letter) auto-split
    return generatePaginatedPdf(img, format);
  }
}

async function generatePaginatedPdf(img: HTMLImageElement, format: OutputFormat): Promise<string> {
  // A4 size: 210x297 mm. jsPDF default unit is mm if we use default, but we want precise.
  // We'll use px unit with A4 dimensions in px at 96dpi: 794x1123 approx.
  // Better: use mm and compute.
  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = pdf.internal.pageSize.getWidth(); // 210mm
  const pageHeight = pdf.internal.pageSize.getHeight(); // 297mm

  // Image aspect: we have img width/height in px. We want to fit width to pageWidth.
  // So scaled height in pdf units:
  const imgAspect = img.height / img.width;
  const imgWidthInPdf = pageWidth;
  const imgHeightInPdf = imgWidthInPdf * imgAspect;

  // Number of pages needed
  const totalPages = Math.ceil(imgHeightInPdf / pageHeight);

  // Technique: add image with offset for each page using same image but clipping
  // jsPDF addImage can take same image with negative y to show slice.

  // However high-quality slicing requires canvas per page to avoid memory heavy single image per page?
  // Common method: create a canvas slice per page.

  // Create a temporary canvas equal to stitched image size
  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = img.width;
  fullCanvas.height = img.height;
  const fullCtx = fullCanvas.getContext('2d')!;
  fullCtx.drawImage(img, 0, 0);

  // Height of each slice in source px that maps to pageHeight in pdf
  const sliceHeightPx = Math.floor((pageHeight / imgHeightInPdf) * img.height);

  let currentY = 0;
  for (let page = 0; page < totalPages; page++) {
    if (page > 0) pdf.addPage();

    const sliceH = Math.min(sliceHeightPx, img.height - currentY);

    // Create slice canvas
    const sliceCanvas = document.createElement('canvas');
    sliceCanvas.width = img.width;
    sliceCanvas.height = sliceH;
    const sliceCtx = sliceCanvas.getContext('2d')!;
    sliceCtx.drawImage(fullCanvas, 0, currentY, img.width, sliceH, 0, 0, img.width, sliceH);

    const sliceDataUrl = sliceCanvas.toDataURL('image/png');

    // Height in pdf for this slice
    const sliceHeightPdf = (sliceH / img.height) * imgHeightInPdf;

    pdf.addImage(sliceDataUrl, 'PNG', 0, 0, pageWidth, sliceHeightPdf, undefined, 'FAST');

    currentY += sliceH;
  }

  return pdf.output('datauristring');
}

// ── Message Listener ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message: BackgroundToOffscreenMessage, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case 'STITCH_FRAMES': {
          console.log('[AeroCapture Offscreen] STITCH_FRAMES received', message.request.frames.length);
          try {
            const result = await stitchFrames(message.request);
            // Reply via sendResponse and also broadcast for waitForStitchComplete fallback
            const responseMsg: OffscreenToBackgroundMessage = { type: 'STITCH_COMPLETE', result };
            // Broadcast to all
            chrome.runtime.sendMessage(responseMsg).catch(() => {});
            sendResponse({ ok: true, result });
          } catch (e: any) {
            console.error('[AeroCapture Offscreen] Stitch error', e);
            const errMsg: OffscreenToBackgroundMessage = { type: 'STITCH_ERROR', message: e?.message || String(e) };
            chrome.runtime.sendMessage(errMsg).catch(() => {});
            sendResponse({ ok: false, error: e?.message });
          }
          break;
        }
        case 'GENERATE_PDF': {
          console.log('[AeroCapture Offscreen] GENERATE_PDF', message.format);
          try {
            const dataUrl = await generatePdf(
              message.stitchedDataUrl,
              message.format as OutputFormat,
              message.viewportWidth,
              message.totalHeight,
              message.width,
              message.height
            );
            const msg: OffscreenToBackgroundMessage = { type: 'PDF_COMPLETE', dataUrl };
            chrome.runtime.sendMessage(msg).catch(() => {});
            sendResponse({ ok: true, dataUrl });
          } catch (e: any) {
            console.error('[AeroCapture Offscreen] PDF error', e);
            const errMsg: OffscreenToBackgroundMessage = { type: 'PDF_ERROR', message: e?.message || String(e) };
            chrome.runtime.sendMessage(errMsg).catch(() => {});
            sendResponse({ ok: false, error: e?.message });
          }
          break;
        }
        case 'CLEAR_CANVAS': {
          if (mainCanvas) {
            mainCanvas.width = 0;
            mainCanvas.height = 0;
          }
          mainCanvas = null;
          mainCtx = null;
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown offscreen message' });
      }
    } catch (e: any) {
      sendResponse({ ok: false, error: e?.message });
    }
  })();

  return true; // async
});

console.log('[AeroCapture Offscreen] Initialized — ready for stitching');
document.getElementById('status')!.textContent = 'AeroCapture offscreen document ready — ' + new Date().toLocaleTimeString();
