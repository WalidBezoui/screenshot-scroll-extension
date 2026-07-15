/**
 * AeroCapture — shared constants
 */

// Canvas limits per spec & Chrome implementation
export const CANVAS_MAX_HEIGHT = 32767; // px
export const CANVAS_MAX_PIXELS = 268_435_456; // ~268M (16384*16384 but spec says 268M)
export const CANVAS_MAX_WIDTH = 32767;

// Rate limit for chrome.tabs.captureVisibleTab ~2 calls/sec → 500ms floor
export const CAPTURE_RATE_LIMIT_MS = 500;

// Restricted pages where content script cannot run or captureVisibleTab fails
export const RESTRICTED_URL_PATTERNS = [
  /^chrome:\/\//,
  /^chrome-extension:\/\//,
  /^edge:\/\//,
  /^about:/,
  /^view-source:/,
  /^https:\/\/chrome\.google\.com\/webstore/,
  /^https:\/\/chromewebstore\.google\.com\//,
];

// Storage keys
export const STORAGE_KEY_SETTINGS = 'aerocapture_settings_v1';

// Default filenames
export function generateFilename(domain: string, ext: 'png' | 'pdf'): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = now.getFullYear();
  const MM = pad(now.getMonth() + 1);
  const dd = pad(now.getDate());
  const HH = pad(now.getHours());
  const mm = pad(now.getMinutes());
  const safeDomain = (domain || 'capture').replace(/[^a-z0-9.-]/gi, '_').slice(0, 40);
  return `${safeDomain}_${yyyy}${MM}${dd}_${HH}${mm}.${ext}`;
}

export const TOOLTIP_COPY = {
  hideSticky: 'Temporarily hides fixed navbars, cookie banners, and sticky CTAs during capture (except first frame) to avoid duplication in the stitched image.',
  smartWait: 'Observes DOM mutations and animationend/transitionend events, resolving early when page becomes stable. Falls back to delay slider after timeout.',
  lazySafe: 'Performs a quick scroll-through before capturing to trigger IntersectionObserver-based lazy-load and loading="lazy" images.',
  stepSize: 'Distance scrolled between frames. Smaller step improves reliability for sticky parallax but increases frames.',
  animDelay: 'Maximum wait after each scroll. With Smart Wait enabled, resolves early if animations settle.'
};
