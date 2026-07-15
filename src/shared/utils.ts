/**
 * Shared utilities
 */

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isRestrictedUrl(url: string): boolean {
  const patterns = [
    /^chrome:\/\//,
    /^chrome-extension:\/\//,
    /^edge:\/\//,
    /^about:/,
    /^view-source:/,
    /^https:\/\/chrome\.google\.com\/webstore/,
    /^https:\/\/chromewebstore\.google\.com\//,
    /^https:\/\/chrome\.google\.com\/webstore\//,
  ];
  return patterns.some(rx => rx.test(url));
}

export function getDomainFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return 'capture';
  }
}

export function estimateFrames(totalHeight: number, viewportHeight: number, stepSize: number): number {
  if (totalHeight <= viewportHeight) return 1;
  // Last scroll is to totalHeight - viewportHeight, so frames = ceil((totalHeight-viewportHeight)/stepSize)+1
  return Math.ceil((totalHeight - viewportHeight) / stepSize) + 1;
}

export function getEstimatedPixels(
  viewportWidth: number,
  totalHeight: number,
  dpr: number,
  exportScale: number
): number {
  return viewportWidth * dpr * exportScale * totalHeight * dpr * exportScale;
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}
