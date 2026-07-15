/**
 * AeroCapture — Background Service Worker (Manifest V3)
 * Orchestrates the capture loop and calls chrome.tabs.captureVisibleTab
 * (this can ONLY be called from the background context)
 *
 * Key responsibilities:
 *  - Rate limit handling (~2 captureVisibleTab calls/sec)
 *  - Scroll loop, pre-flight, sticky handling, lazy-safe pre-pass
 *  - Offscreen document coordination for stitching
 *  - Error handling (tab closed, frame retry, memory guard)
 */

import type {
  AeroSettings,
  BackgroundToContentMessage,
  BackgroundToOffscreenMessage,
  BackgroundToSidePanelMessage,
  CapturedFrame,
  PageInfo,
  SidePanelToBackgroundMessage,
  StitchRequest,
  StitchResult
} from '../shared/types';
import { DEFAULT_SETTINGS as DEFAULTS } from '../shared/types';
import { isRestrictedUrl, getDomainFromUrl, estimateFrames, getEstimatedPixels, sleep } from '../shared/utils';
import { CAPTURE_RATE_LIMIT_MS, STORAGE_KEY_SETTINGS, generateFilename } from '../shared/constants';

// ── State ────────────────────────────────────────────────────────────────────

interface CaptureState {
  isCapturing: boolean;
  tabId: number | null;
  settings: AeroSettings;
  pageInfo: PageInfo | null;
  frames: CapturedFrame[];
  totalFrames: number;
  currentFrame: number;
  originalScrollTop: number;
  originalZoom: number | null;
  lastCaptureTime: number;
  frameTimings: number[]; // per-frame elapsed ms for ETA
  confirmResolve: ((confirmed: boolean) => void) | null;
  abortController: AbortController | null;
}

let captureState: CaptureState = {
  isCapturing: false,
  tabId: null,
  settings: { ...DEFAULTS },
  pageInfo: null,
  frames: [],
  totalFrames: 0,
  currentFrame: 0,
  originalScrollTop: 0,
  originalZoom: null,
  lastCaptureTime: 0,
  frameTimings: [],
  confirmResolve: null,
  abortController: null
};

// ── Offscreen Document Handling ──────────────────────────────────────────────

const OFFSCREEN_URL = 'offscreen.html';

async function ensureOffscreenDocument(): Promise<void> {
  // Check if offscreen doc already exists
  if ('offscreen' in chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') {
    const hasDoc = await chrome.offscreen.hasDocument();
    if (hasDoc) return;
  }

  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.DOM_PARSER],
      justification: 'Stitching screenshots with Canvas and generating PDF'
    });
    // Give offscreen a moment to initialize listeners
    await sleep(300);
  } catch (e: any) {
    // If document already exists, error will say "Only one offscreen..."
    if (!String(e?.message || '').includes('Only a single offscreen')) {
      console.error('[AeroCapture BG] Failed to create offscreen document', e);
      throw e;
    }
  }
}

async function closeOffscreenDocument(): Promise<void> {
  try {
    if ('offscreen' in chrome.offscreen && chrome.offscreen.hasDocument) {
      const hasDoc = await chrome.offscreen.hasDocument();
      if (hasDoc) {
        await chrome.offscreen.closeDocument();
      }
    }
  } catch (e) {
    console.warn('[AeroCapture BG] closeOffscreenDocument failed', e);
  }
}

// Generic message sender to content script with retry and timeout
function sendToContent<T>(tabId: number, message: BackgroundToContentMessage, timeout = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Content script timeout for ${message.type}`)), timeout);
    chrome.tabs.sendMessage(tabId, message, (response) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response as T);
      }
    });
  });
}

// Message to offscreen
function sendToOffscreen(message: BackgroundToOffscreenMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Offscreen timeout for ${message.type}`)), 30000);
    chrome.runtime.sendMessage(message, (response) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

// Message to sidepanel (broadcast)
function sendToSidePanel(message: BackgroundToSidePanelMessage): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Side panel may not be open — ignore
  });
}

// ── Settings persistence ─────────────────────────────────────────────────────

async function loadSettings(): Promise<AeroSettings> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
    const saved = stored[STORAGE_KEY_SETTINGS] as Partial<AeroSettings> | undefined;
    if (saved) {
      return { ...DEFAULTS, ...saved };
    }
  } catch (e) {
    console.warn('[AeroCapture BG] loadSettings failed', e);
  }
  return { ...DEFAULTS };
}

async function saveSettings(partial: Partial<AeroSettings>): Promise<AeroSettings> {
  const current = await loadSettings();
  const merged = { ...current, ...partial };
  await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: merged });
  return merged;
}

// ── Tab helpers ──────────────────────────────────────────────────────────────

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

async function ensureContentScript(tabId: number): Promise<void> {
  // Programmatically inject content script (not declared in manifest to avoid unnecessary injection)
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
    // Wait a bit for injection to settle
    await sleep(200);
  } catch (e: any) {
    // If already injected, execute may still succeed; ignore errors about duplicate?
    console.warn('[AeroCapture BG] executeScript warning', e?.message);
    // If injection fails due to restricted page, let it bubble to abort flow
    if (e?.message?.includes('Cannot access') || e?.message?.includes('restricted')) {
      throw e;
    }
    // Otherwise attempt to proceed — content might already be there
    await sleep(100);
  }
}

// Capture visible tab with rate limit enforcement and retry
async function captureVisibleTabWithRateLimit(windowId?: number, retries = 1): Promise<string> {
  // Enforce rate limit: ensure at least CAPTURE_RATE_LIMIT_MS since last capture
  const now = Date.now();
  const elapsed = now - captureState.lastCaptureTime;
  if (elapsed < CAPTURE_RATE_LIMIT_MS) {
    await sleep(CAPTURE_RATE_LIMIT_MS - elapsed);
  }

  const attemptCapture = async (): Promise<string> => {
    return new Promise((resolve, reject) => {
      chrome.tabs.captureVisibleTab(
        windowId ?? chrome.windows.WINDOW_ID_CURRENT,
        { format: 'png' },
        (dataUrl) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!dataUrl) {
            reject(new Error('captureVisibleTab returned empty'));
          } else {
            resolve(dataUrl);
          }
        }
      );
    });
  };

  try {
    const dataUrl = await attemptCapture();
    captureState.lastCaptureTime = Date.now();
    return dataUrl;
  } catch (err: any) {
    if (retries > 0) {
      console.warn('[AeroCapture BG] Capture failed, retrying once', err?.message);
      await sleep(600);
      try {
        const dataUrl = await attemptCapture();
        captureState.lastCaptureTime = Date.now();
        return dataUrl;
      } catch (e2: any) {
        captureState.lastCaptureTime = Date.now();
        throw e2;
      }
    }
    captureState.lastCaptureTime = Date.now();
    throw err;
  }
}

// ── Pre-flight helpers ───────────────────────────────────────────────────────

async function resetZoom(tabId: number): Promise<number | null> {
  try {
    const currentZoom = await chrome.tabs.getZoom(tabId);
    captureState.originalZoom = currentZoom;
    // Reset to 100% (zoom factor 1)
    if (Math.abs(currentZoom - 1) > 0.01) {
      await chrome.tabs.setZoom(tabId, 1);
      await sleep(300);
    }
    return currentZoom;
  } catch (e) {
    console.warn('[AeroCapture BG] Zoom reset failed', e);
    return null;
  }
}

async function restoreZoom(tabId: number): Promise<void> {
  if (captureState.originalZoom !== null) {
    try {
      await chrome.tabs.setZoom(tabId, captureState.originalZoom);
    } catch {}
    captureState.originalZoom = null;
  }
}

async function restorePageState(tabId: number): Promise<void> {
  try {
    await sendToContent(tabId, { type: 'RESTORE_ALL' }, 3000).catch(() => {});
  } catch {}
  await restoreZoom(tabId);
}

function checkTabValid(tab: chrome.tabs.Tab): { valid: boolean; reason?: string } {
  if (!tab?.id) return { valid: false, reason: 'No tab ID' };
  const url = tab.url || '';
  if (isRestrictedUrl(url)) {
    return { valid: false, reason: `Restricted page: ${url}` };
  }
  return { valid: true };
}

// ── Main Capture Pipeline ────────────────────────────────────────────────────

async function runCapture(tabId: number, settings: AeroSettings): Promise<void> {
  captureState.isCapturing = true;
  captureState.tabId = tabId;
  captureState.settings = settings;
  captureState.frames = [];
  captureState.currentFrame = 0;
  captureState.frameTimings = [];
  captureState.abortController = new AbortController();
  const signal = captureState.abortController.signal;

  const abortIfCancelled = () => {
    if (signal.aborted) throw new Error('Capture cancelled by user');
  };

  try {
    // --- Verify tab ---
    const tab = await chrome.tabs.get(tabId);
    const check = checkTabValid(tab as chrome.tabs.Tab);
    if (!check.valid) {
      throw new Error(check.reason || 'Invalid tab');
    }

    // --- Ensure content script ---
    await ensureContentScript(tabId);
    abortIfCancelled();

    // --- Pre-flight: reset zoom, measure, hide scrollbars ---
    await resetZoom(tabId);
    abortIfCancelled();

    // Get original scroll position
    let scrollPosResp: any = null;
    try {
      scrollPosResp = await sendToContent(tabId, { type: 'GET_SCROLL_POSITION' }, 3000);
      captureState.originalScrollTop = scrollPosResp?.scrollTop ?? 0;
    } catch {
      captureState.originalScrollTop = 0;
    }

    // Hide scrollbars (per spec)
    await sendToContent(tabId, { type: 'HIDE_SCROLLBARS' }, 3000).catch(() => {});
    abortIfCancelled();

    // Get page info
    let pageInfoResp: any = await sendToContent(tabId, { type: 'GET_PAGE_INFO' }, 5000);
    const pageInfo: PageInfo = pageInfoResp.info;
    captureState.pageInfo = pageInfo;

    // Estimate frames
    const estFrames = estimateFrames(pageInfo.scrollHeight, pageInfo.viewportHeight, settings.stepSize);
    captureState.totalFrames = estFrames;

    const estPixels = getEstimatedPixels(pageInfo.viewportWidth, pageInfo.scrollHeight, pageInfo.devicePixelRatio, settings.exportScale);

    // Memory guard: if estimated frames > 40, request confirmation
    if (estFrames > 40) {
      sendToSidePanel({
        type: 'CONFIRMATION_REQUIRED',
        estimatedFrames: estFrames,
        message: `This page is very long (~${estFrames} frames, ~${(estPixels / 1_000_000).toFixed(1)} MP). Capturing may use significant memory. Continue?`
      });

      // Wait for confirmation via promise
      const confirmed = await new Promise<boolean>((resolve) => {
        captureState.confirmResolve = resolve;
        // Auto-reject after 30s if no response
        setTimeout(() => {
          if (captureState.confirmResolve) {
            captureState.confirmResolve(false);
            captureState.confirmResolve = null;
          }
        }, 30000);
      });

      if (!confirmed) {
        throw new Error('Cancelled due to large page size');
      }
    }

    sendToSidePanel({ type: 'CAPTURE_STARTED', totalFrames: estFrames, estimatedPixels: estPixels });

    // --- Optional Lazy Load Safe Mode: pre-pass scroll ---
    if (settings.lazyLoadSafeMode) {
      sendToSidePanel({ type: 'STITCH_PROGRESS' as any, progress: 0, message: 'Pre-scrolling to trigger lazy-load...' } as any);
      try {
        await sendToContent(tabId, { type: 'PREPASS_SCROLL', stepSize: settings.stepSize }, 15000);
      } catch (e) {
        console.warn('[AeroCapture BG] Prepass scroll failed', e);
      }
      abortIfCancelled();
    }

    // --- Ensure offscreen doc for stitching (create early) ---
    await ensureOffscreenDocument();

    // --- Scroll loop ---
    const totalHeight = pageInfo.scrollHeight;
    const viewportHeight = pageInfo.viewportHeight;
    const viewportWidth = pageInfo.viewportWidth;
    const scrollPositions: number[] = [];

    // Compute scroll tops: start at 0, step by stepSize, last is totalHeight - viewportHeight
    let top = 0;
    while (top < totalHeight - viewportHeight) {
      scrollPositions.push(top);
      top += settings.stepSize;
    }
    // Always include bottom
    const bottom = Math.max(0, totalHeight - viewportHeight);
    if (scrollPositions.length === 0 || scrollPositions[scrollPositions.length - 1] !== bottom) {
      scrollPositions.push(bottom);
    }

    // Deduplicate and sort
    const uniqueScrolls = Array.from(new Set(scrollPositions)).sort((a, b) => a - b);
    captureState.totalFrames = uniqueScrolls.length;
    sendToSidePanel({ type: 'CAPTURE_STARTED', totalFrames: uniqueScrolls.length, estimatedPixels: estPixels });

    const windowId = tab.windowId;

    for (let i = 0; i < uniqueScrolls.length; i++) {
      abortIfCancelled();
      const scrollTop = uniqueScrolls[i];
      const frameStartTime = performance.now();

      // Scroll
      try {
        await sendToContent(tabId, { type: 'SCROLL_TO', top: scrollTop }, 3000);
      } catch (e) {
        console.warn(`[AeroCapture BG] Scroll to ${scrollTop} failed`, e);
        // Continue attempting capture anyway
      }

      // Smart Wait
      try {
        await sendToContent(tabId, { type: 'SMART_WAIT', baseDelay: settings.animationDelay, smartWaitEnabled: settings.smartWait }, settings.animationDelay + 2000);
      } catch (e) {
        // Fallback to sleep
        await sleep(settings.animationDelay);
      }

      // Hide sticky elements after first frame if enabled
      if (i === 0 && settings.hideStickyElements) {
        // First frame captured with sticky visible? Per spec hide during all frames except first.
        // So after first capture we hide, but we already scrolled for first frame. So we should capture first before hiding.
        // To implement, we already are at first scroll; we haven't hidden yet. We'll hide after capturing first.
      }

      abortIfCancelled();

      // Capture
      let dataUrl: string;
      try {
        dataUrl = await captureVisibleTabWithRateLimit(windowId, 1);
      } catch (e: any) {
        console.error(`[AeroCapture BG] Frame ${i} capture failed`, e);
        sendToSidePanel({ type: 'CAPTURE_ERROR', message: `Frame ${i + 1} failed: ${e?.message}`, fatal: false });
        // Retry once already handled inside captureVisibleTabWithRateLimit; if still fails, skip? We will create placeholder and continue but flag
        // For resilience, attempt one more manual retry after 500ms
        await sleep(500);
        try {
          dataUrl = await captureVisibleTabWithRateLimit(windowId, 0);
        } catch (e2: any) {
          // If still fails, produce empty and continue but notify side panel to offer retake
          sendToSidePanel({ type: 'CAPTURE_ERROR', message: `Frame ${i + 1} failed after retry. You can retake before finalizing.`, fatal: false });
          continue; // skip this frame? Better to skip to avoid breaking stitching
          // In future: we could keep failed index and allow retake
        }
      }

      // TypeScript guard: dataUrl assigned
      const capturedDataUrl = (dataUrl as string);

      // Determine frame height (CSS): for last frame, height is totalHeight - scrollTop
      const isLast = i === uniqueScrolls.length - 1;
      const frameHeightCSS = isLast ? Math.min(viewportHeight, totalHeight - scrollTop) : viewportHeight;

      const frame: CapturedFrame = {
        dataUrl: capturedDataUrl,
        scrollTop,
        width: viewportWidth,
        height: frameHeightCSS,
        index: i,
        isLast
      };

      captureState.frames.push(frame);
      captureState.currentFrame = i + 1;

      const elapsed = performance.now() - frameStartTime;
      captureState.frameTimings.push(elapsed);
      const avg = captureState.frameTimings.reduce((a, b) => a + b, 0) / captureState.frameTimings.length;
      const remaining = uniqueScrolls.length - (i + 1);
      const eta = remaining * avg;

      // Send progress + thumbnail (last 2-3)
      sendToSidePanel({
        type: 'CAPTURE_PROGRESS',
        currentFrame: i + 1,
        totalFrames: uniqueScrolls.length,
        thumbnailDataUrl: capturedDataUrl,
        avgFrameTimeMs: avg,
        estimatedTimeRemainingMs: eta
      });
      sendToSidePanel({
        type: 'CAPTURE_FRAME_CAPTURED',
        frameIndex: i,
        dataUrl: capturedDataUrl
      });

      // After first frame, hide sticky if enabled
      if (i === 0 && settings.hideStickyElements) {
        try {
          await sendToContent(tabId, { type: 'HIDE_STICKY' }, 3000);
          // Small wait after hiding to let layout settle
          await sleep(100);
        } catch (e) {
          console.warn('[AeroCapture BG] Hide sticky failed', e);
        }
      }

      abortIfCancelled();
    }

    // --- Stitching Phase ---
    sendToSidePanel({ type: 'STITCHING_STARTED' });

    if (captureState.frames.length === 0) {
      throw new Error('No frames captured');
    }

    // Prepare stitch request
    const stitchReq: StitchRequest = {
      frames: captureState.frames,
      viewportWidth,
      viewportHeight,
      totalHeight,
      dpr: pageInfo.devicePixelRatio,
      exportScale: settings.exportScale,
      outputFormat: settings.outputFormat
    };

    let stitchResult: StitchResult;
    try {
      // Send to offscreen for canvas compositing
      const response = await sendToOffscreen({ type: 'STITCH_FRAMES', request: stitchReq });
      // Offscreen will send back via onMessage listener? Actually sendToOffscreen expects direct sendMessage response,
      // but offscreen implementation may use chrome.runtime.onMessage and sendResponse.
      // The promise above will resolve with response if offscreen replies via sendResponse.
      // However to be safe, also listen for STITCH_COMPLETE broadcast.
      if (response && response.result) {
        stitchResult = response.result;
      } else {
        // Wait for broadcast result
        stitchResult = await waitForStitchComplete(60000);
      }
    } catch (e: any) {
      console.error('[AeroCapture BG] Stitching failed', e);
      // Try wait for broadcast as fallback
      try {
        stitchResult = await waitForStitchComplete(10000);
      } catch {
        throw new Error(`Stitching failed: ${e?.message}`);
      }
    }

    // Check limits fallback
    if (stitchResult!.exceedsLimits) {
      sendToSidePanel({
        type: 'LIMIT_FALLBACK',
        exceedsLimits: true,
        message: `Canvas size (${stitchResult!.width}x${stitchResult!.height}, ${(stitchResult!.estimatedPixels / 1e6).toFixed(1)}MP) exceeds browser limits. Falling back to multi-page PDF.`
      });
    }

    // Final complete
    sendToSidePanel({
      type: 'CAPTURE_COMPLETE',
      result: stitchResult!,
      frames: captureState.frames
    });

  } catch (err: any) {
    console.error('[AeroCapture BG] Capture pipeline error', err);
    const msg = err?.message || String(err);
    if (msg.includes('cancelled') || msg.includes('Cancelled')) {
      sendToSidePanel({ type: 'CAPTURE_CANCELLED' });
    } else {
      sendToSidePanel({ type: 'CAPTURE_ERROR', message: msg, fatal: true });
    }
  } finally {
    // Restore page
    if (captureState.tabId) {
      await restorePageState(captureState.tabId).catch(() => {});
    }
    captureState.isCapturing = false;
    captureState.abortController = null;
    captureState.confirmResolve = null;
  }
}

// Helper to wait for offscreen STITCH_COMPLETE broadcast
function waitForStitchComplete(timeoutMs: number): Promise<StitchResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      reject(new Error('Stitch timeout'));
    }, timeoutMs);

    const listener = (msg: any) => {
      if (msg?.type === 'STITCH_COMPLETE' && msg?.result) {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(listener);
        resolve(msg.result as StitchResult);
      } else if (msg?.type === 'STITCH_ERROR') {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(listener);
        reject(new Error(msg.message));
      }
    };

    chrome.runtime.onMessage.addListener(listener);
  });
}

function waitForPdfComplete(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      reject(new Error('PDF generation timeout'));
    }, timeoutMs);

    const listener = (msg: any) => {
      if (msg?.type === 'PDF_COMPLETE' && msg?.dataUrl) {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(listener);
        resolve(msg.dataUrl as string);
      } else if (msg?.type === 'PDF_ERROR') {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(listener);
        reject(new Error(msg.message));
      }
    };

    chrome.runtime.onMessage.addListener(listener);
  });
}

// ── Message Handlers — SidePanel → Background ────────────────────────────────

chrome.runtime.onMessage.addListener((message: SidePanelToBackgroundMessage & { __fromOffscreen?: boolean }, _sender, sendResponse) => {
  (async () => {
    // If message is from offscreen (forwarded), handle separately via other listener
    // But we use single listener for simplicity
    switch (message.type) {
      case 'GET_SETTINGS': {
        const settings = await loadSettings();
        sendToSidePanel({ type: 'SETTINGS', settings });
        sendResponse({ ok: true, settings });
        break;
      }
      case 'SAVE_SETTINGS': {
        const merged = await saveSettings(message.settings);
        sendToSidePanel({ type: 'SETTINGS', settings: merged });
        sendResponse({ ok: true, settings: merged });
        break;
      }
      case 'GET_TAB_INFO': {
        const tab = await getActiveTab();
        if (!tab?.url) {
          sendToSidePanel({ type: 'TAB_INFO', isRestricted: true, domain: '', url: '' });
        } else {
          const restricted = isRestrictedUrl(tab.url);
          sendToSidePanel({
            type: 'TAB_INFO',
            isRestricted: restricted,
            domain: getDomainFromUrl(tab.url),
            url: tab.url
          });
        }
        sendResponse({ ok: true });
        break;
      }
      case 'START_CAPTURE': {
        if (captureState.isCapturing) {
          sendToSidePanel({ type: 'CAPTURE_ERROR', message: 'Capture already in progress', fatal: false });
          sendResponse({ ok: false, error: 'Already capturing' });
          return;
        }

        let tabId = message.tabId;
        if (!tabId) {
          const active = await getActiveTab();
          tabId = active?.id;
        }
        if (!tabId) {
          sendToSidePanel({ type: 'CAPTURE_ERROR', message: 'No active tab found', fatal: true });
          sendResponse({ ok: false });
          return;
        }

        // Save settings snapshot
        await saveSettings(message.settings);
        captureState.settings = message.settings;

        // Start capture async (don't await)
        runCapture(tabId, message.settings);

        sendResponse({ ok: true });
        break;
      }
      case 'CANCEL_CAPTURE': {
        if (captureState.abortController) {
          captureState.abortController.abort();
        }
        if (captureState.tabId) {
          await restorePageState(captureState.tabId);
        }
        captureState.isCapturing = false;
        sendToSidePanel({ type: 'CAPTURE_CANCELLED' });
        sendResponse({ ok: true });
        break;
      }
      case 'CONFIRM_LARGE_CAPTURE': {
        if (captureState.confirmResolve) {
          captureState.confirmResolve(message.confirmed);
          captureState.confirmResolve = null;
        }
        sendResponse({ ok: true });
        break;
      }
      case 'REQUEST_DOWNLOAD': {
        try {
          const filename = message.filename || generateFilename('capture', message.dataUrl.includes('pdf') ? 'pdf' : 'png');
          await chrome.downloads.download({
            url: message.dataUrl,
            filename
          });
          sendResponse({ ok: true });
        } catch (e: any) {
          console.error('[AeroCapture BG] Download failed', e);
          sendResponse({ ok: false, error: e?.message });
        }
        break;
      }
      case 'REQUEST_PDF_GENERATION': {
        // Forward to offscreen to generate PDF from stitched image
        try {
          await ensureOffscreenDocument();
          // Send request, then wait for PDF_COMPLETE
          chrome.runtime.sendMessage({
            type: 'GENERATE_PDF',
            stitchedDataUrl: message.stitchedDataUrl,
            format: message.format,
            viewportWidth: message.viewportWidth,
            totalHeight: message.totalHeight,
            width: 0, // will be inferred
            height: 0
          } as BackgroundToOffscreenMessage);

          const pdfDataUrl = await waitForPdfComplete(30000);
          // Trigger download via side panel? But background can also download
          await chrome.downloads.download({
            url: pdfDataUrl,
            filename: message.filename
          });
          sendResponse({ ok: true, dataUrl: pdfDataUrl });
        } catch (e: any) {
          console.error('[AeroCapture BG] PDF generation failed', e);
          sendResponse({ ok: false, error: e?.message });
        }
        break;
      }
      case 'RETAKE_FRAME': {
        // TODO: implement single frame retake logic
        // For now, just notify not implemented yet
        sendToSidePanel({ type: 'CAPTURE_ERROR', message: 'Retake frame not yet implemented — please restart capture', fatal: false });
        sendResponse({ ok: false });
        break;
      }
      default:
        sendResponse({ ok: false, error: 'Unknown message' });
    }
  })();

  return true; // async response
});

// ── Tab lifecycle guards ─────────────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  if (captureState.isCapturing && captureState.tabId === tabId) {
    console.warn('[AeroCapture BG] Tab closed mid-capture, aborting');
    if (captureState.abortController) captureState.abortController.abort();
    captureState.isCapturing = false;
    sendToSidePanel({ type: 'CAPTURE_ERROR', message: 'Tab closed during capture', fatal: true });
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (captureState.isCapturing && captureState.tabId === tabId) {
    if (changeInfo.url || changeInfo.status === 'loading') {
      // Navigation occurred
      console.warn('[AeroCapture BG] Tab navigated mid-capture, aborting');
      if (captureState.abortController) captureState.abortController.abort();
      // Don't immediately set isCapturing false, let runCapture finally handle restoration?
      // But send error
      sendToSidePanel({ type: 'CAPTURE_ERROR', message: 'Page navigated during capture — aborted and restored', fatal: true });
    }
  }
});

// ── Side Panel open behavior ─────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  // Enable side panel to open on action click
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => {
      console.warn('[AeroCapture BG] setPanelBehavior failed', e);
    });
  }
  console.log('[AeroCapture BG] Installed — SidePanel behavior set');
});

// Also set on startup (service worker may restart)
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

console.log('[AeroCapture BG] Service worker initialized');
