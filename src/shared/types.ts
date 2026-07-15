/**
 * AeroCapture — Shared message contracts between
 * content script, background service worker, offscreen document, and side panel UI.
 * Strict TypeScript types for MV3 message passing.
 */

// ──────────────────────────────────────────────────────────────────────────────
// Settings — persisted via chrome.storage.local
// ──────────────────────────────────────────────────────────────────────────────

export interface AeroSettings {
  stepSize: number; // 200–1000 px CSS
  animationDelay: number; // 200–2000 ms
  smartWait: boolean;
  lazyLoadSafeMode: boolean;
  hideStickyElements: boolean;
  outputFormat: OutputFormat;
  exportScale: ExportScale;
  theme: 'dark' | 'light';
  onboardingCompleted: boolean;
}

export type OutputFormat = 'png' | 'pdf-single' | 'pdf-paginated';
export type ExportScale = 1 | 2 | 3;

export const DEFAULT_SETTINGS: AeroSettings = {
  stepSize: 800,
  animationDelay: 600,
  smartWait: true,
  lazyLoadSafeMode: true,
  hideStickyElements: true,
  outputFormat: 'png',
  exportScale: 2,
  theme: 'dark',
  onboardingCompleted: false,
};

// ──────────────────────────────────────────────────────────────────────────────
// Page measurement (content → background)
// ──────────────────────────────────────────────────────────────────────────────

export interface PageInfo {
  scrollHeight: number; // CSS px
  viewportHeight: number;
  viewportWidth: number;
  devicePixelRatio: number;
  url: string;
  domain: string;
  hasFixedElements: boolean;
  fixedElementsCount: number;
}

// ──────────────────────────────────────────────────────────────────────────────
// Capture frame model
// ──────────────────────────────────────────────────────────────────────────────

export interface CapturedFrame {
  dataUrl: string; // png data URI from captureVisibleTab
  scrollTop: number; // CSS px
  width: number; // CSS px (viewport width)
  height: number; // CSS px (viewport height, or cropped for last)
  index: number;
  isLast: boolean;
}

export interface StitchRequest {
  frames: CapturedFrame[];
  viewportWidth: number;
  viewportHeight: number;
  totalHeight: number;
  dpr: number;
  exportScale: ExportScale;
  outputFormat: OutputFormat;
}

export interface StitchResult {
  dataUrl: string; // final stitched PNG
  width: number; // final pixel width
  height: number; // final pixel height
  exceedsLimits: boolean;
  fallbackToPdf: boolean;
  estimatedPixels: number;
}

// ──────────────────────────────────────────────────────────────────────────────
// Message unions — SidePanel ↔ Background
// ──────────────────────────────────────────────────────────────────────────────

export type SidePanelToBackgroundMessage =
  | { type: 'START_CAPTURE'; settings: AeroSettings; tabId?: number }
  | { type: 'CANCEL_CAPTURE' }
  | { type: 'CONFIRM_LARGE_CAPTURE'; confirmed: boolean }
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; settings: Partial<AeroSettings> }
  | { type: 'REQUEST_DOWNLOAD'; dataUrl: string; filename: string }
  | { type: 'REQUEST_PDF_GENERATION'; stitchedDataUrl: string; format: OutputFormat; filename: string; viewportWidth: number; totalHeight: number }
  | { type: 'RETAKE_FRAME'; frameIndex: number }
  | { type: 'GET_TAB_INFO' }

export type BackgroundToSidePanelMessage =
  | { type: 'SETTINGS'; settings: AeroSettings }
  | { type: 'TAB_INFO'; isRestricted: boolean; domain: string; url: string }
  | { type: 'CAPTURE_STARTED'; totalFrames: number; estimatedPixels: number }
  | { type: 'CAPTURE_PROGRESS'; currentFrame: number; totalFrames: number; thumbnailDataUrl?: string; avgFrameTimeMs: number; estimatedTimeRemainingMs: number }
  | { type: 'CAPTURE_FRAME_CAPTURED'; frameIndex: number; dataUrl: string }
  | { type: 'CAPTURE_COMPLETE'; result: StitchResult; frames: CapturedFrame[] }
  | { type: 'CAPTURE_ERROR'; message: string; fatal: boolean }
  | { type: 'CAPTURE_CANCELLED' }
  | { type: 'CONFIRMATION_REQUIRED'; estimatedFrames: number; message: string }
  | { type: 'DOWNLOAD_STARTED' }
  | { type: 'STITCHING_STARTED' }
  | { type: 'LIMIT_FALLBACK'; exceedsLimits: boolean; message: string }

// ──────────────────────────────────────────────────────────────────────────────
// Background ↔ Content
// ──────────────────────────────────────────────────────────────────────────────

export type BackgroundToContentMessage =
  | { type: 'GET_PAGE_INFO' }
  | { type: 'PREFLIGHT'; hideSticky: boolean }
  | { type: 'HIDE_STICKY' }
  | { type: 'SHOW_STICKY' }
  | { type: 'HIDE_SCROLLBARS' }
  | { type: 'SHOW_SCROLLBARS' }
  | { type: 'SCROLL_TO'; top: number }
  | { type: 'SMART_WAIT'; baseDelay: number; smartWaitEnabled: boolean }
  | { type: 'PREPASS_SCROLL'; stepSize: number }
  | { type: 'RESTORE_ALL' }
  | { type: 'GET_SCROLL_POSITION' }

export type ContentToBackgroundMessage =
  | { type: 'PAGE_INFO'; info: PageInfo }
  | { type: 'SCROLL_COMPLETE'; scrollTop: number }
  | { type: 'PREPASS_COMPLETE' }
  | { type: 'STICKY_HIDDEN'; count: number }
  | { type: 'STICKY_SHOWN' }
  | { type: 'RESTORE_COMPLETE' }
  | { type: 'SMART_WAIT_COMPLETE'; stable: boolean; elapsedMs: number }
  | { type: 'ERROR'; message: string }

// ──────────────────────────────────────────────────────────────────────────────
// Background ↔ Offscreen
// ──────────────────────────────────────────────────────────────────────────────

export type BackgroundToOffscreenMessage =
  | { type: 'STITCH_FRAMES'; request: StitchRequest }
  | { type: 'GENERATE_PDF'; stitchedDataUrl: string; format: OutputFormat; viewportWidth: number; totalHeight: number; width: number; height: number }
  | { type: 'CLEAR_CANVAS' }

export type OffscreenToBackgroundMessage =
  | { type: 'STITCH_COMPLETE'; result: StitchResult }
  | { type: 'STITCH_PROGRESS'; progress: number; message?: string }
  | { type: 'STITCH_ERROR'; message: string }
  | { type: 'PDF_COMPLETE'; dataUrl: string; filename?: string }
  | { type: 'PDF_ERROR'; message: string }

// Union for all runtime messages (for type guards)
export type RuntimeMessage =
  | SidePanelToBackgroundMessage
  | BackgroundToSidePanelMessage
  | BackgroundToContentMessage
  | ContentToBackgroundMessage
  | BackgroundToOffscreenMessage
  | OffscreenToBackgroundMessage;
