/**
 * AeroCapture — Side Panel UI
 * Premium SaaS aesthetic, dark mode default, emerald accents
 * Handles controls, capturing state, preview, toasts, onboarding
 */

import type {
  AeroSettings,
  OutputFormat,
  ExportScale,
  BackgroundToSidePanelMessage,
  SidePanelToBackgroundMessage,
  StitchResult,
  CapturedFrame
} from '../shared/types';
import { DEFAULT_SETTINGS } from '../shared/types';
import { formatMs } from '../shared/utils';
import { STORAGE_KEY_SETTINGS, TOOLTIP_COPY, generateFilename } from '../shared/constants';
import { jsPDF } from 'jspdf';

// ── DOM references ───────────────────────────────────────────────────────────

const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
const $$ = (sel: string) => Array.from(document.querySelectorAll(sel)) as HTMLElement[];

const startBtn = $('#startCaptureBtn') as HTMLButtonElement;
const restrictedBanner = $('#restrictedBanner');
const stepSlider = $('#stepSizeSlider') as HTMLInputElement;
const stepLabel = $('#stepSizeLabel');
const animSlider = $('#animDelaySlider') as HTMLInputElement;
const animLabel = $('#animDelayLabel');
const smartWaitToggle = $('#smartWaitToggle') as HTMLInputElement;
const lazyToggle = $('#lazyLoadToggle') as HTMLInputElement;
const hideStickyToggle = $('#hideStickyToggle') as HTMLInputElement;
const domainText = $('#domainText');
const domainInfo = $('#domainInfo');

const controlsView = $('#controlsView');
const capturingView = $('#capturingView');
const previewView = $('#previewView');

const progressCircle = $('#progressCircle') as unknown as SVGCircleElement;
const progressCount = $('#progressCount');
const progressStatus = $('#progressStatus');
const etaText = $('#etaText');
const thumbnailStrip = $('#thumbnailStrip');
const cancelBtn = $('#cancelBtn') as HTMLButtonElement;
const memoryWarning = $('#memoryWarning');

const confirmDialog = $('#confirmDialog');
const confirmMessage = $('#confirmMessage');
const confirmContinue = $('#confirmContinue') as HTMLButtonElement;
const confirmCancel = $('#confirmCancel') as HTMLButtonElement;

const previewImage = $('#previewImage') as HTMLImageElement;
const previewContainer = $('#previewContainer');
const previewWrapper = $('#previewWrapper');
const zoomInBtn = $('#zoomInBtn') as HTMLButtonElement;
const zoomOutBtn = $('#zoomOutBtn') as HTMLButtonElement;
const zoomLabel = $('#zoomLabel');
const finalStats = $('#finalStats');
const finalDimensions = $('#finalDimensions');
const downloadPngBtn = $('#downloadPngBtn') as HTMLButtonElement;
const downloadPdfBtn = $('#downloadPdfBtn') as HTMLButtonElement;
const copyClipboardBtn = $('#copyClipboardBtn') as HTMLButtonElement;
const retakeBtn = $('#retakeBtn') as HTMLButtonElement;
const discardBtn = $('#discardBtn') as HTMLButtonElement;
const limitFallbackNotice = $('#limitFallbackNotice');

const settingsBtn = $('#settingsBtn') as HTMLButtonElement;
const settingsDrawer = $('#settingsDrawer');
const settingsBackdrop = $('#settingsBackdrop');
const closeSettingsBtn = $('#closeSettingsBtn') as HTMLButtonElement;
const themeToggle = $('#themeToggle') as HTMLButtonElement;
const themeDarkBtn = $('#themeDarkBtn') as HTMLButtonElement;
const themeLightBtn = $('#themeLightBtn') as HTMLButtonElement;
const resetSettingsBtn = $('#resetSettingsBtn') as HTMLButtonElement;
const clearStorageBtn = $('#clearStorageBtn') as HTMLButtonElement;
const toastContainer = $('#toastContainer');

// Onboarding
const onboardingOverlay = $('#onboardingOverlay');
const onboardStepNumber = $('#onboardStepNumber');
const onboardTitle = $('#onboardTitle');
const onboardDesc = $('#onboardDesc');
const onboardProgress = $('#onboardProgress');
const onboardNext = $('#onboardNext') as HTMLButtonElement;
const onboardSkip = $('#onboardSkip') as HTMLButtonElement;

// ── State ────────────────────────────────────────────────────────────────────

let settings: AeroSettings = { ...DEFAULT_SETTINGS };
let isRestricted = false;
let currentDomain = '';
let currentUrl = '';
let capturing = false;

let stitchedResult: StitchResult | null = null;
let capturedFrames: CapturedFrame[] = [];
let thumbnails: string[] = [];

let zoom = 1;
let panX = 0;
let panY = 0;
let isDragging = false;
let dragStartX = 0;
let dragStartY = 0;

// Onboarding steps
const onboardingSteps = [
  {
    title: 'Welcome to AeroCapture',
    desc: 'Pixel-perfect full-page screenshots for dynamic landing pages with scroll-reveal and lazy-load.',
    target: null as string | null
  },
  {
    title: 'Tune your capture',
    desc: 'Step Size controls scroll distance per frame. Animation Delay + Smart Wait ensure fade-ins and transitions settle before each shot.',
    target: '#stepSizeSlider'
  },
  {
    title: 'Premium options',
    desc: 'Lazy Safe Mode triggers lazy images via pre-scroll. Hide Sticky prevents duplicated navbars. Choose PNG, single-page PDF, or paginated A4.',
    target: null
  }
];
let onboardingIndex = 0;

// ── Utilities ────────────────────────────────────────────────────────────────

function showToast(message: string, type: 'success' | 'error' | 'info' = 'info') {
  const toast = document.createElement('div');
  const bg = type === 'success' ? 'bg-emerald-600' : type === 'error' ? 'bg-rose-600' : 'bg-slate-800';
  toast.className = `toast pointer-events-auto px-4 py-3 rounded-lg ${bg} border border-white/10 text-white text-[13px] shadow-xl flex items-center gap-2`;
  toast.innerHTML = `<span>${type === 'success' ? '✅' : type === 'error' ? '⚠️' : 'ℹ️'}</span><span>${message}</span>`;
  toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-10px)';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

function setView(view: 'controls' | 'capturing' | 'preview') {
  controlsView.classList.toggle('hidden', view !== 'controls');
  capturingView.classList.toggle('hidden', view !== 'capturing');
  previewView.classList.toggle('hidden', view !== 'preview');
}

function updateProgressRing(current: number, total: number) {
  const circumference = 2 * Math.PI * 64; // r=64
  const progress = total > 0 ? current / total : 0;
  const offset = circumference * (1 - progress);
  progressCircle.style.strokeDasharray = `${circumference}`;
  progressCircle.style.strokeDashoffset = `${offset}`;
  progressCount.textContent = `${current}/${total}`;
}

function addThumbnail(dataUrl: string) {
  thumbnails.unshift(dataUrl);
  thumbnails = thumbnails.slice(0, 3); // last 2-3 per spec

  thumbnailStrip.innerHTML = '';
  thumbnails.forEach((url) => {
    const wrap = document.createElement('div');
    wrap.className = 'w-20 h-14 rounded-md overflow-hidden border border-zinc-700/50 bg-slate-800 flex-shrink-0';
    const img = document.createElement('img');
    img.src = url;
    img.className = 'w-full h-full object-cover object-top';
    wrap.appendChild(img);
    thumbnailStrip.appendChild(wrap);
  });
}

function formatStats(result: StitchResult, frames: CapturedFrame[]): string {
  const mp = (result.width * result.height / 1_000_000).toFixed(1);
  return `${frames.length} frames • ${mp}MP • ${result.exceedsLimits ? '⚠️ large' : ''}`;
}

function getOutputFilename(ext: 'png' | 'pdf'): string {
  return generateFilename(currentDomain || 'capture', ext);
}

// ── Settings persistence ─────────────────────────────────────────────────────

async function loadSettings(): Promise<AeroSettings> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
    const saved = stored[STORAGE_KEY_SETTINGS] as Partial<AeroSettings> | undefined;
    if (saved) {
      return { ...DEFAULT_SETTINGS, ...saved };
    }
  } catch {}
  return { ...DEFAULT_SETTINGS };
}

async function saveSettings(partial: Partial<AeroSettings>) {
  const newSettings = { ...settings, ...partial };
  settings = newSettings;
  try {
    await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: newSettings });
    // Also notify background
    chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: partial } as SidePanelToBackgroundMessage).catch(() => {});
  } catch (e) {
    console.warn('Save settings failed', e);
  }
  syncUIFromSettings();
}

function syncUIFromSettings() {
  stepSlider.value = String(settings.stepSize);
  stepLabel.textContent = `${settings.stepSize}px`;
  animSlider.value = String(settings.animationDelay);
  animLabel.textContent = `${settings.animationDelay}ms`;
  smartWaitToggle.checked = settings.smartWait;
  lazyToggle.checked = settings.lazyLoadSafeMode;
  hideStickyToggle.checked = settings.hideStickyElements;

  // Segmented controls
  $$('[data-format]').forEach(btn => {
    const isActive = btn.getAttribute('data-format') === settings.outputFormat;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
  $$('[data-scale]').forEach(btn => {
    const isActive = Number(btn.getAttribute('data-scale')) === settings.exportScale;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });

  // Theme
  applyTheme(settings.theme);
}

function applyTheme(theme: 'dark' | 'light') {
  const html = document.documentElement;
  if (theme === 'dark') {
    html.classList.add('dark');
    document.body.classList.remove('bg-zinc-50', 'text-zinc-900');
    document.body.classList.add('bg-slate-900', 'text-zinc-100');
    themeDarkBtn.classList.add('active');
    themeLightBtn.classList.remove('active');
  } else {
    html.classList.remove('dark');
    document.body.classList.remove('bg-slate-900', 'text-zinc-100');
    document.body.classList.add('bg-zinc-50', 'text-zinc-900');
    themeDarkBtn.classList.remove('active');
    themeLightBtn.classList.add('active');
  }
}

// ── Tab info ─────────────────────────────────────────────────────────────────

async function refreshTabInfo() {
  try {
    chrome.runtime.sendMessage({ type: 'GET_TAB_INFO' } as SidePanelToBackgroundMessage).catch(() => {});
    // Also query directly for quick UI
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url) {
      currentUrl = tab.url;
      try {
        currentDomain = new URL(tab.url).hostname.replace(/^www\./, '');
      } catch { currentDomain = 'capture'; }
      domainText.textContent = currentDomain;

      const restrictedPatterns = [
        /^chrome:\/\//,
        /^chrome-extension:\/\//,
        /^edge:\/\//,
        /^about:/,
        /^view-source:/,
        /chrome\.google\.com\/webstore/,
        /chromewebstore\.google\.com/
      ];
      isRestricted = restrictedPatterns.some(rx => rx.test(tab.url || ''));
      if (isRestricted) {
        restrictedBanner.classList.remove('hidden');
        startBtn.disabled = true;
        startBtn.title = 'Cannot capture restricted page (chrome://, Web Store, etc.)';
        domainInfo.classList.add('border-amber-500/30', 'text-amber-300');
      } else {
        restrictedBanner.classList.add('hidden');
        startBtn.disabled = false;
        startBtn.removeAttribute('title');
        domainInfo.classList.remove('border-amber-500/30', 'text-amber-300');
      }
    }
  } catch (e) {
    console.warn('refreshTabInfo failed', e);
    domainText.textContent = 'Unknown';
  }
}

// ── Capture control ──────────────────────────────────────────────────────────

function startCapture() {
  if (capturing || isRestricted) return;
  capturing = true;
  thumbnails = [];
  thumbnailStrip.innerHTML = '';
  updateProgressRing(0, 1);
  progressStatus.textContent = 'Preparing capture...';
  etaText.textContent = 'Estimating...';
  memoryWarning.classList.add('hidden');
  setView('capturing');

  const msg: SidePanelToBackgroundMessage = {
    type: 'START_CAPTURE',
    settings
  };
  chrome.runtime.sendMessage(msg).catch((e) => {
    console.error('START_CAPTURE failed', e);
    showToast('Failed to start capture: ' + (e?.message || ''), 'error');
    capturing = false;
    setView('controls');
  });
}

function cancelCapture() {
  chrome.runtime.sendMessage({ type: 'CANCEL_CAPTURE' } as SidePanelToBackgroundMessage).catch(() => {});
  capturing = false;
  setView('controls');
  showToast('Capture cancelled, page restored', 'info');
}

function showConfirmation(estimatedFrames: number, message: string) {
  confirmMessage.textContent = message;
  confirmDialog.classList.remove('hidden');
}

// ── Preview handling ─────────────────────────────────────────────────────────

function showPreview(result: StitchResult, frames: CapturedFrame[]) {
  stitchedResult = result;
  capturedFrames = frames;
  previewImage.src = result.dataUrl;
  previewImage.style.width = `${result.width}px`;
  previewImage.style.height = `${result.height}px`;

  // Reset zoom/pan
  zoom = Math.min(1, 380 / result.width); // fit to container width ~380px
  if (zoom < 0.1) zoom = 0.1;
  panX = 0;
  panY = 0;
  updatePreviewTransform();

  finalStats.textContent = formatStats(result, frames);
  finalDimensions.textContent = `${result.width} × ${result.height}px`;

  if (result.exceedsLimits || result.fallbackToPdf) {
    limitFallbackNotice.textContent = `⚠️ Canvas size ${result.width}×${result.height} (${(result.estimatedPixels / 1e6).toFixed(1)}MP) exceeds browser limits (~32767px / 268M px). PNG may be truncated — multi-page PDF fallback recommended.`;
    limitFallbackNotice.classList.remove('hidden');
  } else {
    limitFallbackNotice.classList.add('hidden');
  }

  setView('preview');
  capturing = false;
}

function updatePreviewTransform() {
  const scale = zoom;
  previewWrapper.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
}

// Zoom controls
function zoomIn() {
  zoom = Math.min(zoom * 1.25, 5);
  updatePreviewTransform();
}
function zoomOut() {
  zoom = Math.max(zoom / 1.25, 0.05);
  updatePreviewTransform();
}

// Pan handling
let startPanX = 0, startPanY = 0;
previewContainer.addEventListener('pointerdown', (e) => {
  isDragging = true;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  startPanX = panX;
  startPanY = panY;
  previewContainer.setPointerCapture(e.pointerId);
});
previewContainer.addEventListener('pointermove', (e) => {
  if (!isDragging) return;
  panX = startPanX + (e.clientX - dragStartX);
  panY = startPanY + (e.clientY - dragStartY);
  updatePreviewTransform();
});
previewContainer.addEventListener('pointerup', () => {
  isDragging = false;
});
previewContainer.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    if (e.deltaY < 0) zoomIn();
    else zoomOut();
  }
}, { passive: false });

// ── Download / Export ────────────────────────────────────────────────────────

function triggerDownload(dataUrl: string, filename: string) {
  // Use chrome.downloads via background
  chrome.runtime.sendMessage({
    type: 'REQUEST_DOWNLOAD',
    dataUrl,
    filename
  } as SidePanelToBackgroundMessage).catch(() => {
    // Fallback: anchor download
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    a.click();
  });
  showToast(`Downloading ${filename}`, 'success');
}

async function handleDownloadPng() {
  if (!stitchedResult) return;
  const filename = getOutputFilename('png');
  triggerDownload(stitchedResult.dataUrl, filename);
}

async function handleDownloadPdf() {
  if (!stitchedResult) return;
  const filename = getOutputFilename('pdf');
  const format = settings.outputFormat;

  // If outputFormat is png but user clicked Download PDF, we still generate PDF from PNG
  const pdfFormat: OutputFormat = format.startsWith('pdf') ? format : 'pdf-single';

  // Try to generate PDF in sidepanel using jsPDF directly from stitched image
  try {
    // If single page, check if height huge — if exceeds limit, fallback to paginated automatically
    const img = stitchedResult.dataUrl;
    const w = stitchedResult.width;
    const h = stitchedResult.height;

    if (pdfFormat === 'pdf-single') {
      // Check if single page feasible
      if (h > 14400 || w * h > 268_435_456) {
        showToast('Single-page PDF too large, switching to paginated A4', 'info');
        await generateAndDownloadPaginatedPdf(img, w, h, filename);
        return;
      }
      const pdf = new jsPDF({
        orientation: w > h ? 'landscape' : 'portrait',
        unit: 'px',
        format: [w, h]
      });
      pdf.addImage(img, 'PNG', 0, 0, w, h);
      const pdfDataUrl = pdf.output('datauristring');
      triggerDownload(pdfDataUrl, filename);
    } else {
      await generateAndDownloadPaginatedPdf(img, w, h, filename);
    }
  } catch (e: any) {
    console.error('PDF generation failed', e);
    showToast('PDF generation failed, trying background generation', 'error');
    // Fallback to background/offscreen generation
    chrome.runtime.sendMessage({
      type: 'REQUEST_PDF_GENERATION',
      stitchedDataUrl: stitchedResult.dataUrl,
      format: pdfFormat,
      filename,
      viewportWidth: 0,
      totalHeight: 0
    } as SidePanelToBackgroundMessage).catch(() => {});
  }
}

async function generateAndDownloadPaginatedPdf(dataUrl: string, width: number, height: number, filename: string) {
  // Paginated A4 via canvas slicing in sidepanel
  const img = new Image();
  img.src = dataUrl;
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = rej;
  });

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const imgAspect = height / width;
  const imgW = pageW;
  const imgH = imgW * imgAspect;
  const sliceHeightPx = Math.floor((pageH / imgH) * height);

  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = width;
  fullCanvas.height = height;
  const ctx = fullCanvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0);

  let y = 0;
  let pageIndex = 0;
  while (y < height) {
    if (pageIndex > 0) pdf.addPage();
    const sliceH = Math.min(sliceHeightPx, height - y);
    const sliceCanvas = document.createElement('canvas');
    sliceCanvas.width = width;
    sliceCanvas.height = sliceH;
    const sCtx = sliceCanvas.getContext('2d')!;
    sCtx.drawImage(fullCanvas, 0, y, width, sliceH, 0, 0, width, sliceH);
    const sliceUrl = sliceCanvas.toDataURL('image/png');
    const sliceHPdf = (sliceH / height) * imgH;
    pdf.addImage(sliceUrl, 'PNG', 0, 0, pageW, sliceHPdf);
    y += sliceH;
    pageIndex++;
  }

  const out = pdf.output('datauristring');
  triggerDownload(out, filename);
}

async function handleCopyClipboard() {
  if (!stitchedResult) return;
  try {
    const res = await fetch(stitchedResult.dataUrl);
    const blob = await res.blob();
    // @ts-ignore ClipboardItem may not be typed
    const item = new ClipboardItem({ [blob.type]: blob });
    await navigator.clipboard.write([item]);
    showToast('Copied to clipboard', 'success');
  } catch (e: any) {
    console.error('Clipboard failed', e);
    showToast('Clipboard copy failed: ' + (e?.message || ''), 'error');
  }
}

// ── Message listeners — Background → SidePanel ───────────────────────────────

chrome.runtime.onMessage.addListener((message: BackgroundToSidePanelMessage) => {
  switch (message.type) {
    case 'SETTINGS': {
      settings = message.settings;
      syncUIFromSettings();
      break;
    }
    case 'TAB_INFO': {
      isRestricted = message.isRestricted;
      currentDomain = message.domain;
      currentUrl = message.url;
      domainText.textContent = currentDomain || '—';
      if (isRestricted) {
        restrictedBanner.classList.remove('hidden');
        startBtn.disabled = true;
      } else {
        restrictedBanner.classList.add('hidden');
        if (!capturing) startBtn.disabled = false;
      }
      break;
    }
    case 'CAPTURE_STARTED': {
      capturing = true;
      updateProgressRing(0, message.totalFrames);
      progressStatus.textContent = `Capturing ${message.totalFrames} frames...`;
      if (message.estimatedPixels > 200_000_000) {
        memoryWarning.textContent = `⚠️ High memory estimate: ${(message.estimatedPixels / 1e6).toFixed(1)}MP — may take a while.`;
        memoryWarning.classList.remove('hidden');
      }
      break;
    }
    case 'CAPTURE_PROGRESS': {
      updateProgressRing(message.currentFrame, message.totalFrames);
      progressStatus.textContent = `Frame ${message.currentFrame} of ${message.totalFrames}`;
      etaText.textContent = `Avg ${formatMs(message.avgFrameTimeMs)} • ETA ${formatMs(message.estimatedTimeRemainingMs)}`;
      if (message.thumbnailDataUrl) {
        addThumbnail(message.thumbnailDataUrl);
      }
      break;
    }
    case 'CAPTURE_FRAME_CAPTURED': {
      // Optionally already handled via progress thumbnail
      break;
    }
    case 'STITCHING_STARTED': {
      progressStatus.textContent = 'Stitching frames...';
      etaText.textContent = 'Compositing canvas';
      break;
    }
    case 'CAPTURE_COMPLETE': {
      showPreview(message.result, message.frames);
      showToast('Capture complete', 'success');
      break;
    }
    case 'CAPTURE_ERROR': {
      showToast(message.message, message.fatal ? 'error' : 'info');
      if (message.fatal) {
        capturing = false;
        setView('controls');
      }
      break;
    }
    case 'CAPTURE_CANCELLED': {
      capturing = false;
      setView('controls');
      showToast('Capture cancelled', 'info');
      break;
    }
    case 'CONFIRMATION_REQUIRED': {
      showConfirmation(message.estimatedFrames, message.message);
      break;
    }
    case 'LIMIT_FALLBACK': {
      limitFallbackNotice.textContent = message.message;
      limitFallbackNotice.classList.remove('hidden');
      memoryWarning.textContent = message.message;
      memoryWarning.classList.remove('hidden');
      break;
    }
  }
});

// ── UI event bindings ────────────────────────────────────────────────────────

function initEvents() {
  startBtn.addEventListener('click', startCapture);
  cancelBtn.addEventListener('click', cancelCapture);

  stepSlider.addEventListener('input', () => {
    const val = Number(stepSlider.value);
    stepLabel.textContent = `${val}px`;
  });
  stepSlider.addEventListener('change', () => {
    saveSettings({ stepSize: Number(stepSlider.value) });
  });

  animSlider.addEventListener('input', () => {
    const val = Number(animSlider.value);
    animLabel.textContent = `${val}ms`;
  });
  animSlider.addEventListener('change', () => {
    saveSettings({ animationDelay: Number(animSlider.value) });
  });

  smartWaitToggle.addEventListener('change', () => {
    saveSettings({ smartWait: smartWaitToggle.checked });
  });
  lazyToggle.addEventListener('change', () => {
    saveSettings({ lazyLoadSafeMode: lazyToggle.checked });
  });
  hideStickyToggle.addEventListener('change', () => {
    saveSettings({ hideStickyElements: hideStickyToggle.checked });
  });

  // Segmented controls
  $$('[data-format]').forEach(btn => {
    btn.addEventListener('click', () => {
      const fmt = btn.getAttribute('data-format') as OutputFormat;
      saveSettings({ outputFormat: fmt });
    });
  });
  $$('[data-scale]').forEach(btn => {
    btn.addEventListener('click', () => {
      const scale = Number(btn.getAttribute('data-scale')) as ExportScale;
      saveSettings({ exportScale: scale });
    });
  });

  // Confirmation dialog
  confirmContinue.addEventListener('click', () => {
    confirmDialog.classList.add('hidden');
    chrome.runtime.sendMessage({ type: 'CONFIRM_LARGE_CAPTURE', confirmed: true }).catch(() => {});
  });
  confirmCancel.addEventListener('click', () => {
    confirmDialog.classList.add('hidden');
    chrome.runtime.sendMessage({ type: 'CONFIRM_LARGE_CAPTURE', confirmed: false }).catch(() => {});
    capturing = false;
    setView('controls');
  });

  // Preview actions
  downloadPngBtn.addEventListener('click', handleDownloadPng);
  downloadPdfBtn.addEventListener('click', handleDownloadPdf);
  copyClipboardBtn.addEventListener('click', handleCopyClipboard);
  retakeBtn.addEventListener('click', () => {
    setView('controls');
    stitchedResult = null;
  });
  discardBtn.addEventListener('click', () => {
    setView('controls');
    stitchedResult = null;
    capturedFrames = [];
    thumbnails = [];
    showToast('Discarded', 'info');
  });

  zoomInBtn.addEventListener('click', zoomIn);
  zoomOutBtn.addEventListener('click', zoomOut);

  // Settings drawer
  settingsBtn.addEventListener('click', () => {
    settingsDrawer.classList.remove('hidden');
  });
  const closeDrawer = () => settingsDrawer.classList.add('hidden');
  closeSettingsBtn.addEventListener('click', closeDrawer);
  settingsBackdrop.addEventListener('click', closeDrawer);

  themeToggle.addEventListener('click', () => {
    const next = settings.theme === 'dark' ? 'light' : 'dark';
    saveSettings({ theme: next });
  });
  themeDarkBtn.addEventListener('click', () => saveSettings({ theme: 'dark' }));
  themeLightBtn.addEventListener('click', () => saveSettings({ theme: 'light' }));

  resetSettingsBtn.addEventListener('click', async () => {
    await chrome.storage.local.remove(STORAGE_KEY_SETTINGS);
    settings = { ...DEFAULT_SETTINGS, theme: settings.theme, onboardingCompleted: settings.onboardingCompleted };
    syncUIFromSettings();
    showToast('Settings reset', 'success');
  });
  clearStorageBtn.addEventListener('click', async () => {
    // Clear only preview? We store settings only, so just clear UI
    stitchedResult = null;
    capturedFrames = [];
    thumbnails = [];
    previewImage.src = '';
    setView('controls');
    showToast('Cache cleared', 'info');
  });

  // Onboarding
  onboardNext.addEventListener('click', () => {
    onboardingIndex++;
    if (onboardingIndex >= onboardingSteps.length) {
      finishOnboarding();
    } else {
      showOnboardingStep(onboardingIndex);
    }
  });
  onboardSkip.addEventListener('click', finishOnboarding);

  // Tooltip titles via constants
  document.querySelectorAll('[title]').forEach(el => {
    // Enhance with native title already present
  });
}

// ── Onboarding ───────────────────────────────────────────────────────────────

function showOnboardingStep(idx: number) {
  const step = onboardingSteps[idx];
  onboardingOverlay.classList.remove('hidden');
  onboardStepNumber.textContent = String(idx + 1);
  onboardTitle.textContent = step.title;
  onboardDesc.textContent = step.desc;
  onboardProgress.style.width = `${((idx + 1) / onboardingSteps.length) * 100}%`;
  onboardNext.textContent = idx === onboardingSteps.length - 1 ? 'Got it' : 'Next';

  // Highlight target if any
  $$('.ring-emerald-500').forEach(el => el.classList.remove('ring-2', 'ring-emerald-500', 'ring-offset-2', 'ring-offset-slate-900'));
  if (step.target) {
    const target = document.querySelector(step.target) as HTMLElement;
    if (target) {
      target.classList.add('ring-2', 'ring-emerald-500', 'ring-offset-2', 'ring-offset-slate-900');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function finishOnboarding() {
  onboardingOverlay.classList.add('hidden');
  $$('.ring-emerald-500').forEach(el => el.classList.remove('ring-2', 'ring-emerald-500', 'ring-offset-2', 'ring-offset-slate-900'));
  saveSettings({ onboardingCompleted: true });
}

// ── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  settings = await loadSettings();
  syncUIFromSettings();
  initEvents();
  await refreshTabInfo();

  // Listen for tab changes to update domain info
  chrome.tabs.onActivated.addListener(refreshTabInfo);
  chrome.tabs.onUpdated.addListener((_tabId, _info, tab) => {
    if (tab.active) refreshTabInfo();
  });

  // Request current settings from background (ensures sync)
  chrome.runtime.sendMessage({ type: 'GET_SETTINGS' } as SidePanelToBackgroundMessage).catch(() => {});
  chrome.runtime.sendMessage({ type: 'GET_TAB_INFO' } as SidePanelToBackgroundMessage).catch(() => {});

  // Onboarding if not completed
  if (!settings.onboardingCompleted) {
    setTimeout(() => {
      showOnboardingStep(0);
    }, 500);
  }

  // Keyboard accessibility: ESC closes drawer / dialog
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!confirmDialog.classList.contains('hidden')) {
        confirmDialog.classList.add('hidden');
      } else if (!settingsDrawer.classList.contains('hidden')) {
        settingsDrawer.classList.add('hidden');
      } else if (!onboardingOverlay.classList.contains('hidden')) {
        finishOnboarding();
      }
    }
  });

  console.log('[AeroCapture SidePanel] initialized', settings);
}

init();
