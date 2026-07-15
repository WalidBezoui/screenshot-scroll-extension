/**
 * AeroCapture — Content Script
 * Injected only to:
 *  (a) measure page/viewport/DPR
 *  (b) perform scroll steps (instant)
 *  (c) detect & hide fixed/sticky elements
 *  (d) detect animation/lazy-load completion
 *
 * Messaging: strictly typed via shared types.
 */

import type { BackgroundToContentMessage, ContentToBackgroundMessage, PageInfo } from '../shared/types';

// ── State for sticky handling ────────────────────────────────────────────────

interface HiddenElementRecord {
  el: HTMLElement;
  originalVisibility: string;
  originalOpacity: string;
  wasHidden: boolean;
}

let hiddenElements: HiddenElementRecord[] = [];
let scrollbarStyleEl: HTMLStyleElement | null = null;
let originalOverflowHtml: string = '';
let originalOverflowBody: string = '';

function getPageInfo(): PageInfo {
  const scrollHeight = Math.max(
    document.documentElement.scrollHeight,
    document.body.scrollHeight
  );
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth; // use innerWidth for visible viewport
  const dpr = window.devicePixelRatio || 1;

  // Quick scan for fixed elements count
  let fixedCount = 0;
  try {
    const all = document.querySelectorAll<HTMLElement>('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const style = window.getComputedStyle(el);
      if (style.position === 'fixed' || style.position === 'sticky') {
        // heuristic: ignore tiny or invisible
        if (style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.1) {
          fixedCount++;
        }
      }
    }
  } catch { /* ignore */ }

  return {
    scrollHeight,
    viewportHeight,
    viewportWidth,
    devicePixelRatio: dpr,
    url: window.location.href,
    domain: window.location.hostname.replace(/^www\./, ''),
    hasFixedElements: fixedCount > 0,
    fixedElementsCount: fixedCount
  };
}

/**
 * Detect all elements with computed position: fixed or sticky.
 * Returns live elements list. Stores for later restore.
 */
function detectStickyElements(): HTMLElement[] {
  const result: HTMLElement[] = [];
  const all = document.querySelectorAll<HTMLElement>('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    // Skip our own style element
    if (el.id === 'aerocapture-scrollbar-hide') continue;
    try {
      const cs = window.getComputedStyle(el);
      if ((cs.position === 'fixed' || cs.position === 'sticky') &&
          cs.display !== 'none' &&
          cs.visibility !== 'hidden' &&
          parseFloat(cs.opacity) > 0) {
        // Additional heuristic: must be reasonably sized and within viewport at least partially for fixed
        // For sticky, include all.
        result.push(el);
      }
    } catch { /* skip */ }
  }
  return result;
}

function hideStickyElements(): number {
  if (hiddenElements.length > 0) {
    // Already hidden
    return hiddenElements.length;
  }
  const stickyEls = detectStickyElements();
  hiddenElements = stickyEls.map(el => {
    const origVis = el.style.visibility;
    const origOpacity = el.style.opacity;
    return {
      el,
      originalVisibility: origVis,
      originalOpacity: origOpacity,
      wasHidden: false
    };
  });

  hiddenElements.forEach(rec => {
    // Use !important via style.setProperty to override
    rec.el.style.setProperty('visibility', 'hidden', 'important');
  });

  return hiddenElements.length;
}

function showStickyElements(): void {
  hiddenElements.forEach(rec => {
    try {
      // Restore original inline visibility
      if (rec.originalVisibility) {
        rec.el.style.setProperty('visibility', rec.originalVisibility);
      } else {
        rec.el.style.removeProperty('visibility');
      }
      // opacity restore not needed for sticky hiding, but keep symmetric
      if (rec.originalOpacity) {
        rec.el.style.setProperty('opacity', rec.originalOpacity);
      } else {
        // if we didn't touch opacity, leave
      }
    } catch { /* ignore */ }
  });
  hiddenElements = [];
}

function hideScrollbars(): void {
  if (scrollbarStyleEl) return;
  originalOverflowHtml = document.documentElement.style.overflow;
  originalOverflowBody = document.body.style.overflow;

  // Inject style to hide scrollbars and hide overflow
  scrollbarStyleEl = document.createElement('style');
  scrollbarStyleEl.id = 'aerocapture-scrollbar-hide';
  scrollbarStyleEl.textContent = `
    html, body {
      overflow: hidden !important;
      scrollbar-width: none !important;
      -ms-overflow-style: none !important;
    }
    html::-webkit-scrollbar, body::-webkit-scrollbar {
      display: none !important;
      width: 0 !important;
      height: 0 !important;
    }
    /* Hide all scrollbars globally during capture */
    ::-webkit-scrollbar {
      display: none !important;
      width: 0 !important;
      height: 0 !important;
    }
  `;
  document.documentElement.appendChild(scrollbarStyleEl);

  document.documentElement.style.setProperty('overflow', 'hidden', 'important');
  document.body.style.setProperty('overflow', 'hidden', 'important');
}

function showScrollbars(): void {
  try {
    if (scrollbarStyleEl && scrollbarStyleEl.parentNode) {
      scrollbarStyleEl.parentNode.removeChild(scrollbarStyleEl);
    }
  } catch {}
  scrollbarStyleEl = null;

  try {
    document.documentElement.style.overflow = originalOverflowHtml;
    document.body.style.overflow = originalOverflowBody;
  } catch {}
}

function scrollToInstant(top: number): void {
  // Use instant behavior — never smooth (indeterminate timing per spec)
  window.scrollTo({ top, left: 0, behavior: 'instant' as ScrollBehavior });
  // Ensure scroll happened
  // Some pages have scroll listeners that interfere; force via documentElement too
  document.documentElement.scrollTop = top;
  document.body.scrollTop = top;
}

/**
 * Hybrid wait strategy:
 * - If smartWait disabled → sleep baseDelay
 * - If enabled → observe DOM mutations + transitionend/animationend, resolve early when stable,
 *   with max timeout = baseDelay
 */
function smartWait(baseDelay: number, smartWaitEnabled: boolean): Promise<{ stable: boolean; elapsedMs: number }> {
  const start = performance.now();

  if (!smartWaitEnabled) {
    return new Promise(resolve => {
      setTimeout(() => {
        resolve({ stable: true, elapsedMs: performance.now() - start });
      }, baseDelay);
    });
  }

  return new Promise(resolve => {
    let settled = false;
    let stabilityTimer: number | null = null;
    const STABILITY_THRESHOLD = 120; // ms of quiet after last activity to consider stable

    const finish = (stable: boolean) => {
      if (settled) return;
      settled = true;
      if (stabilityTimer !== null) window.clearTimeout(stabilityTimer);
      observer.disconnect();
      document.removeEventListener('transitionend', onActivity, true);
      document.removeEventListener('animationend', onActivity, true);
      document.removeEventListener('animationstart', onActivity, true);
      resolve({ stable, elapsedMs: performance.now() - start });
    };

    const resetStabilityTimer = () => {
      if (stabilityTimer !== null) window.clearTimeout(stabilityTimer);
      stabilityTimer = window.setTimeout(() => {
        finish(true);
      }, STABILITY_THRESHOLD);
    };

    const onActivity = () => {
      // Any mutation or animation event resets quiet timer
      resetStabilityTimer();
    };

    // Observe DOM mutations that could indicate lazy-load or reveal animations
    const observer = new MutationObserver(() => {
      onActivity();
    });

    try {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'src', 'data-src', 'loading']
      });
    } catch {
      // fallback: observe body only
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    }

    document.addEventListener('transitionend', onActivity, true);
    document.addEventListener('animationend', onActivity, true);
    document.addEventListener('animationstart', onActivity, true);

    // Kick off stability timer immediately — if no activity, we still resolve early
    resetStabilityTimer();

    // Max timeout fallback = baseDelay
    window.setTimeout(() => {
      finish(false); // timeout without stable detection — still proceed
    }, Math.max(200, baseDelay));
  });
}

/**
 * Lazy Load Safe Mode — pre-pass scroll-through to trigger IntersectionObserver-based lazy images
 * and loading="lazy" before capture.
 * Fast scroll, not capturing.
 */
async function prePassScroll(stepSize: number): Promise<void> {
  const info = getPageInfo();
  const total = info.scrollHeight;
  // Scroll in viewport/2 increments for thorough triggering
  const step = Math.max(200, Math.min(stepSize, info.viewportHeight * 0.75));
  let current = 0;

  // Scroll down
  while (current < total) {
    scrollToInstant(current);
    // Minimal wait to allow IntersectionObserver to fire
    await new Promise(r => setTimeout(r, 80));
    // Force lazy images to load if they are in or near viewport: trigger scroll events
    window.dispatchEvent(new Event('scroll'));
    current += step;
  }

  // Ensure bottom reached
  scrollToInstant(total);
  await new Promise(r => setTimeout(r, 120));

  // Scroll back to top for actual capture start
  scrollToInstant(0);
  await new Promise(r => setTimeout(r, 150));
}

function restoreAll(): void {
  showStickyElements();
  showScrollbars();
  // Also ensure opacity tweaks cleared
  hiddenElements = [];
}

// ── Message handling ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(
  (message: BackgroundToContentMessage, _sender, sendResponse: (resp: ContentToBackgroundMessage) => void) => {
    (async () => {
      try {
        switch (message.type) {
          case 'GET_PAGE_INFO': {
            const info = getPageInfo();
            sendResponse({ type: 'PAGE_INFO', info });
            break;
          }
          case 'PREFLIGHT': {
            // Preflight includes hiding scrollbars, measuring
            hideScrollbars();
            if (message.hideSticky) {
              // Note: spec says hide during all frames except first. So preflight should NOT hide yet
              // Background will manage first frame before hiding. We'll leave hidden false here unless requested
            }
            const info = getPageInfo();
            sendResponse({ type: 'PAGE_INFO', info });
            break;
          }
          case 'HIDE_STICKY': {
            const count = hideStickyElements();
            sendResponse({ type: 'STICKY_HIDDEN', count });
            break;
          }
          case 'SHOW_STICKY': {
            showStickyElements();
            sendResponse({ type: 'STICKY_SHOWN' });
            break;
          }
          case 'HIDE_SCROLLBARS': {
            hideScrollbars();
            const info = getPageInfo();
            sendResponse({ type: 'PAGE_INFO', info });
            break;
          }
          case 'SHOW_SCROLLBARS': {
            showScrollbars();
            sendResponse({ type: 'PAGE_INFO', info: getPageInfo() });
            break;
          }
          case 'SCROLL_TO': {
            scrollToInstant(message.top);
            // Yield a microtask to let scroll settle
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r as any)));
            sendResponse({ type: 'SCROLL_COMPLETE', scrollTop: window.scrollY });
            break;
          }
          case 'SMART_WAIT': {
            const result = await smartWait(message.baseDelay, message.smartWaitEnabled);
            sendResponse({ type: 'SMART_WAIT_COMPLETE', stable: result.stable, elapsedMs: result.elapsedMs });
            break;
          }
          case 'PREPASS_SCROLL': {
            await prePassScroll(message.stepSize);
            sendResponse({ type: 'PREPASS_COMPLETE' });
            break;
          }
          case 'RESTORE_ALL': {
            restoreAll();
            sendResponse({ type: 'RESTORE_COMPLETE' });
            break;
          }
          case 'GET_SCROLL_POSITION': {
            sendResponse({ type: 'SCROLL_COMPLETE', scrollTop: window.scrollY });
            break;
          }
          default: {
            // Unknown message type — acknowledge to avoid hanging
            // @ts-ignore
            sendResponse({ type: 'ERROR', message: `Unknown content message ${(message as any).type}` });
          }
        }
      } catch (err: any) {
        sendResponse({ type: 'ERROR', message: err?.message || String(err) });
      }
    })();

    // Return true for async sendResponse
    return true;
  }
);

// ── Safety: restore on beforeunload incase capture aborted abruptly ────────
window.addEventListener('beforeunload', () => {
  try { restoreAll(); } catch {}
});

// Signal injection complete (useful for background)
console.debug('[AeroCapture] content script injected', {
  url: window.location.href,
  hasChromeRuntime: !!chrome.runtime?.id
});
