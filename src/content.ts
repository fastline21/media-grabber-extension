import {
  DetectedMedia,
  DownloadResponse,
  ExtMessage,
  MediaType,
  ScannedImage,
  buildMediaLabelAndFilename,
  formatBytes,
} from './types';

const MIN_WIDTH = 200;
const MIN_HEIGHT = 120;

interface VideoOverlay {
  overlayId: string;
  video: HTMLVideoElement;
  host: HTMLDivElement;
  shadow: ShadowRoot;
  container: HTMLDivElement;
  pill: HTMLDivElement;
  progressBar: HTMLDivElement;
  mainBtn: HTMLButtonElement;
  iconSvg: SVGElement;
  spinner: HTMLDivElement;
  labelSpan: HTMLSpanElement;
  countSpan: HTMLSpanElement;
  actionBtn: HTMLButtonElement;
  dropdown: HTMLDivElement;
  toast: HTMLDivElement;
  resizeObserver: ResizeObserver;
  dismissed: boolean;
  menuOpen: boolean;
  isDownloading: boolean;
  currentJobId: string | null;
  canceledJobIds: Set<string>;
  activeStatusTimer: number | null;
  boundMedia: DetectedMedia[];
}

const overlays = new Map<HTMLVideoElement, VideoOverlay>();
const overlaysById = new Map<string, VideoOverlay>();

// Cache of all media items detected in this specific frame
const frameMediaMap = new Map<string, DetectedMedia>();

// Track the video element that most recently started loading or playing
let lastActiveVideo: HTMLVideoElement | null = null;
let updatePositionsRaf: number | null = null;
const isIncognitoContext = Boolean(chrome.extension.inIncognitoContext);

/**
 * Returns the direct non-blob HTTP/HTTPS video URL if one is set directly on the video or <source> elements.
 */
function getDirectVideoUrl(video: HTMLVideoElement): string | null {
  const candidates: string[] = [];
  if (video.currentSrc) candidates.push(video.currentSrc);
  if (video.src) candidates.push(video.src);
  video.querySelectorAll('source').forEach((s) => {
    if (s.src) candidates.push(s.src);
  });

  for (const src of candidates) {
    if (src && (src.startsWith('http://') || src.startsWith('https://')) && !src.startsWith('blob:') && !src.startsWith('data:')) {
      return src;
    }
  }
  return null;
}

/**
 * Rule A: Direct Video URLs (Highest Priority)
 * Binds ONLY the exact direct URL to this video. Never attaches other streams.
 */
function bindDirectMediaIfPresent(overlay: VideoOverlay): boolean {
  const directUrl = getDirectVideoUrl(overlay.video);
  if (!directUrl) return false;

  // Use rich detected metadata from background if available, otherwise construct direct item
  const cached = frameMediaMap.get(directUrl);
  if (cached) {
    overlay.boundMedia = [cached];
  } else {
    let type: MediaType = 'other';
    if (/\.m3u8(\?|$|#)/i.test(directUrl)) type = 'm3u8';
    else if (/\.mp4(\?|$|#)/i.test(directUrl)) type = 'mp4';
    else if (/\.webm(\?|$|#)/i.test(directUrl)) type = 'webm';
    else if (/\.mkv(\?|$|#)/i.test(directUrl)) type = 'mkv';
    else if (/\.mov(\?|$|#)/i.test(directUrl)) type = 'mov';

    const { filename, label, subtitle, isMaster } = buildMediaLabelAndFilename(
      directUrl,
      type,
      document.title
    );

    overlay.boundMedia = [
      {
        url: directUrl,
        type,
        contentType: `video/${type === 'm3u8' ? 'mp4' : type}`,
        tabId: 0,
        frameId: 0,
        headers: {},
        timestamp: Date.now(),
        filename,
        label,
        subtitle,
        isMaster,
      },
    ];
  }
  return true;
}

/**
 * Rule B: blob: / MSE Streams (.m3u8 / HLS) in the Same Frame
 * Binds stream ONLY to lastActiveVideo (or currently playing video) if multiple videos exist.
 */
function bindMseStreamToAppropriateVideo(media: DetectedMedia): void {
  // Check if any video has this exact direct URL (Rule A)
  for (const overlay of overlays.values()) {
    const directUrl = getDirectVideoUrl(overlay.video);
    if (directUrl === media.url) {
      overlay.boundMedia = [media];
      updateOverlay(overlay);
      return;
    }
  }

  // Find eligible blob/MSE video elements in this frame (videos without a conflicting direct URL)
  const eligibleOverlays: VideoOverlay[] = [];
  for (const overlay of overlays.values()) {
    const directUrl = getDirectVideoUrl(overlay.video);
    if (!directUrl) {
      eligibleOverlays.push(overlay);
    }
  }

  if (eligibleOverlays.length === 0) {
    // If all videos have direct URLs, do not force-bind an unmatched stream
    return;
  }

  // If there is only 1 eligible video in the frame, bind to it
  if (eligibleOverlays.length === 1) {
    const target = eligibleOverlays[0];
    if (!target.boundMedia.some((m) => m.url === media.url)) {
      target.boundMedia.push(media);
    }
    updateOverlay(target);
    return;
  }

  // Multiple videos in the same frame: find currently playing video or lastActiveVideo
  let targetOverlay = eligibleOverlays.find(
    (o) => !o.video.paused && !o.video.ended && o.video.readyState > 1
  );

  if (!targetOverlay && lastActiveVideo) {
    targetOverlay = overlays.get(lastActiveVideo);
  }

  if (!targetOverlay) {
    targetOverlay = eligibleOverlays[0];
  }

  if (targetOverlay) {
    if (!targetOverlay.boundMedia.some((m) => m.url === media.url)) {
      targetOverlay.boundMedia.push(media);
    }
    updateOverlay(targetOverlay);
  }
}

function createOverlayStyles(): string {
  return `
    :host {
      all: initial;
      position: fixed;
      z-index: 2147483647;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    }

    .vg-container {
      position: relative;
      display: inline-flex;
      flex-direction: column;
      align-items: flex-end;
      pointer-events: auto;
      opacity: 0.78;
      transition: opacity 150ms ease, transform 150ms ease;
    }

    .vg-container:hover,
    .vg-container.active {
      opacity: 1;
    }

    .vg-pill {
      position: relative;
      display: inline-flex;
      align-items: center;
      height: 32px;
      border-radius: 999px;
      background: rgba(15, 18, 28, 0.85);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
      color: #f8fafc;
      overflow: hidden;
      user-select: none;
      font-size: 12px;
      font-weight: 600;
      transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
    }

    .vg-container:hover .vg-pill,
    .vg-container.active .vg-pill {
      background: rgba(15, 18, 28, 0.95);
      border-color: rgba(255, 255, 255, 0.25);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);
    }

    .vg-pill.downloading {
      background: rgba(15, 23, 42, 0.92);
      border-color: rgba(99, 102, 241, 0.45);
    }

    /* Bottom animated progress bar */
    .vg-progress-fill {
      position: absolute;
      left: 0;
      bottom: 0;
      height: 3px;
      width: 0%;
      background: linear-gradient(90deg, #6366f1, #a855f7);
      transition: width 200ms ease;
      pointer-events: none;
      display: none;
    }

    .vg-progress-fill.active {
      display: block;
    }

    .vg-btn-main {
      appearance: none;
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 100%;
      padding: 0 10px 0 12px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.01em;
      white-space: nowrap;
      transition: background 120ms ease;
    }

    .vg-btn-main:hover {
      background: rgba(255, 255, 255, 0.08);
    }

    .vg-icon-arrow {
      width: 14px;
      height: 14px;
      fill: #818cf8;
      flex-shrink: 0;
    }

    .vg-spinner {
      display: none;
      width: 12px;
      height: 12px;
      border: 2px solid rgba(129, 140, 248, 0.25);
      border-top-color: #818cf8;
      border-radius: 50%;
      animation: vg-spin 700ms linear infinite;
      flex-shrink: 0;
    }

    .vg-spinner.active {
      display: inline-block;
    }

    @keyframes vg-spin {
      to { transform: rotate(360deg); }
    }

    .vg-label {
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
    }

    .vg-count {
      font-size: 11px;
      font-weight: 700;
      color: #818cf8;
    }

    .vg-sep {
      width: 1px;
      height: 14px;
      background: rgba(255, 255, 255, 0.16);
    }

    .vg-btn-action {
      appearance: none;
      border: none;
      background: transparent;
      color: rgba(255, 255, 255, 0.65);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      padding: 0 9px;
      font-size: 14px;
      font-weight: 600;
      line-height: 1;
      transition: background 120ms ease, color 120ms ease;
    }

    .vg-btn-action:hover {
      background: rgba(255, 255, 255, 0.12);
      color: #ffffff;
    }

    .vg-btn-action.cancel-btn {
      color: #f87171;
      font-size: 11px;
      font-weight: 600;
      padding: 0 10px;
    }

    .vg-btn-action.cancel-btn:hover {
      background: rgba(239, 68, 68, 0.20);
      color: #fca5a5;
    }

    .vg-dropdown {
      margin-top: 6px;
      min-width: 280px;
      max-width: 380px;
      max-height: 280px;
      overflow-y: auto;
      background: rgba(15, 18, 28, 0.95);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      padding: 6px;
      display: none;
      flex-direction: column;
      gap: 4px;
    }

    .vg-dropdown.open {
      display: flex;
    }

    .vg-dropdown-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 8px 4px 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      margin-bottom: 2px;
    }

    .vg-header-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #94a3b8;
    }

    .vg-private-shield {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(147, 51, 234, 0.25);
      border: 1px solid rgba(192, 132, 252, 0.4);
      color: #e9d5ff;
    }

    .vg-item {
      appearance: none;
      border: none;
      background: transparent;
      color: #f1f5f9;
      text-align: left;
      cursor: pointer;
      padding: 8px 10px;
      border-radius: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-family: inherit;
      transition: background 120ms ease;
    }

    .vg-item:hover {
      background: rgba(99, 102, 241, 0.22);
      color: #ffffff;
    }

    .vg-item-left {
      display: flex;
      flex-direction: column;
      gap: 2px;
      overflow: hidden;
      min-width: 0;
      flex: 1;
    }

    .vg-item-header {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow: hidden;
    }

    .vg-badge {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 2px 6px;
      border-radius: 4px;
      background: #334155;
      color: #cbd5e1;
      flex-shrink: 0;
      letter-spacing: 0.02em;
    }

    .vg-badge.best {
      background: linear-gradient(135deg, #6366f1, #9333ea);
      color: #ffffff;
    }

    .vg-badge.drm {
      background: #dc2626;
      color: #ffffff;
    }

    .vg-item.drm {
      opacity: 0.65;
      cursor: not-allowed;
    }

    .vg-item.drm:hover {
      background: rgba(220, 38, 38, 0.15);
    }

    .vg-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11.5px;
      font-weight: 600;
      color: #f8fafc;
    }

    .vg-subtitle {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 10px;
      color: #94a3b8;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    .vg-item-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .vg-size {
      font-size: 11px;
      color: #94a3b8;
      white-space: nowrap;
    }

    .vg-item-dl-arrow {
      width: 12px;
      height: 12px;
      fill: rgba(255, 255, 255, 0.4);
      transition: fill 120ms ease, transform 120ms ease;
    }

    .vg-item:hover .vg-item-dl-arrow {
      fill: #818cf8;
      transform: translateY(1px);
    }

    .vg-toast {
      display: none;
      font-size: 11px;
      padding: 6px 10px;
      border-radius: 6px;
      background: #1e293b;
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #cbd5e1;
      text-align: center;
      margin-top: 4px;
    }

    .vg-toast.visible {
      display: block;
    }
  `;
}

function showToast(overlay: VideoOverlay, message: string, duration = 2500): void {
  overlay.toast.textContent = message;
  overlay.toast.classList.add('visible');
  setTimeout(() => {
    overlay.toast.classList.remove('visible');
  }, duration);
}

function setPillNormal(overlay: VideoOverlay, count: number): void {
  if (overlay.activeStatusTimer) {
    clearTimeout(overlay.activeStatusTimer);
    overlay.activeStatusTimer = null;
  }
  overlay.isDownloading = false;
  overlay.currentJobId = null;
  overlay.pill.classList.remove('downloading');
  overlay.progressBar.classList.remove('active');
  overlay.progressBar.style.width = '0%';
  overlay.spinner.classList.remove('active');
  overlay.iconSvg.style.display = 'inline-block';
  overlay.labelSpan.textContent = 'Download';
  overlay.countSpan.textContent = `(${count})`;
  overlay.countSpan.style.display = 'inline';
  overlay.actionBtn.textContent = '×';
  overlay.actionBtn.title = 'Dismiss for this video';
  overlay.actionBtn.classList.remove('cancel-btn');
}

function setPillProgress(overlay: VideoOverlay, percent: number, jobId: string): void {
  if (overlay.activeStatusTimer) {
    clearTimeout(overlay.activeStatusTimer);
    overlay.activeStatusTimer = null;
  }
  overlay.isDownloading = true;
  overlay.currentJobId = jobId;
  overlay.pill.classList.add('downloading');
  overlay.progressBar.classList.add('active');
  overlay.progressBar.style.width = `${Math.min(99, Math.max(1, percent))}%`;
  overlay.iconSvg.style.display = 'none';
  overlay.spinner.classList.add('active');
  overlay.labelSpan.textContent = `${percent}%`;
  overlay.countSpan.style.display = 'none';
  overlay.actionBtn.textContent = 'Cancel';
  overlay.actionBtn.title = 'Cancel download';
  overlay.actionBtn.classList.add('cancel-btn');
}

function setPillStatus(overlay: VideoOverlay, label: string, revertAfterMs?: number, currentCount = 1): void {
  if (overlay.activeStatusTimer) {
    clearTimeout(overlay.activeStatusTimer);
    overlay.activeStatusTimer = null;
  }

  overlay.isDownloading = false;
  overlay.currentJobId = null;
  overlay.pill.classList.remove('downloading');
  overlay.progressBar.classList.remove('active');
  overlay.progressBar.style.width = '0%';
  overlay.spinner.classList.remove('active');
  overlay.iconSvg.style.display = 'inline-block';
  overlay.labelSpan.textContent = label;
  overlay.countSpan.style.display = 'none';
  overlay.actionBtn.textContent = '×';
  overlay.actionBtn.classList.remove('cancel-btn');

  if (revertAfterMs) {
    overlay.activeStatusTimer = window.setTimeout(() => {
      overlay.activeStatusTimer = null;
      setPillNormal(overlay, currentCount);
    }, revertAfterMs);
  }
}

function createArrowSvg(): SVGElement {
  const arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arrowSvg.setAttribute('viewBox', '0 0 20 20');
  arrowSvg.setAttribute('class', 'vg-item-dl-arrow');
  const arrowPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  arrowPath.setAttribute(
    'd',
    'M10 3a1 1 0 0 1 1 1v8.586l2.293-2.293a1 1 0 1 1 1.414 1.414l-4 4a1 1 0 0 1-1.414 0l-4-4a1 1 0 1 1 1.414-1.414L9 12.586V4a1 1 0 0 1 1-1zM4 17a1 1 0 0 1 1-1h10a1 1 0 1 1 0 2H5a1 1 0 0 1-1-1z'
  );
  arrowSvg.appendChild(arrowPath);
  return arrowSvg;
}

function renderDropdownItems(overlay: VideoOverlay, items: DetectedMedia[]): void {
  overlay.dropdown.textContent = '';

  const header = document.createElement('div');
  header.className = 'vg-dropdown-header';

  const headerTitle = document.createElement('span');
  headerTitle.className = 'vg-header-title';
  headerTitle.textContent = 'Detected Streams';
  header.appendChild(headerTitle);

  if (isIncognitoContext) {
    const shield = document.createElement('span');
    shield.className = 'vg-private-shield';
    shield.textContent = 'Private';
    header.appendChild(shield);
  }

  overlay.dropdown.appendChild(header);

  for (const item of items) {
    if (item.isDrm) {
      const btn = document.createElement('button');
      btn.className = 'vg-item drm';
      btn.type = 'button';

      const left = document.createElement('div');
      left.className = 'vg-item-left';

      const itemHeader = document.createElement('div');
      itemHeader.className = 'vg-item-header';

      const badge = document.createElement('span');
      badge.className = 'vg-badge drm';
      badge.textContent = 'DRM';

      const name = document.createElement('span');
      name.className = 'vg-name';
      name.textContent = item.label || item.filename;

      itemHeader.appendChild(badge);
      itemHeader.appendChild(name);

      const subtitle = document.createElement('span');
      subtitle.className = 'vg-subtitle';
      subtitle.textContent = item.drmReason || 'DRM Protected (Unsupported)';

      left.appendChild(itemHeader);
      left.appendChild(subtitle);

      const right = document.createElement('div');
      right.className = 'vg-item-right';

      const lock = document.createElement('span');
      lock.className = 'vg-size';
      lock.textContent = 'Protected 🔒';

      right.appendChild(lock);

      btn.appendChild(left);
      btn.appendChild(right);

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        showToast(overlay, '⚠️ DRM protected streams cannot be downloaded');
      });

      overlay.dropdown.appendChild(btn);
      continue;
    }

    if (item.type === 'm3u8' && item.variants && item.variants.length > 0) {
      for (const variant of item.variants) {
        const btn = document.createElement('button');
        btn.className = 'vg-item';
        btn.type = 'button';

        const left = document.createElement('div');
        left.className = 'vg-item-left';

        const itemHeader = document.createElement('div');
        itemHeader.className = 'vg-item-header';

        const badge = document.createElement('span');
        badge.className = `vg-badge ${variant.isBest ? 'best' : ''}`;
        badge.textContent = variant.isBest ? `BEST ${variant.label}` : variant.label;

        const name = document.createElement('span');
        name.className = 'vg-name';
        name.textContent = item.label || item.filename;

        itemHeader.appendChild(badge);
        itemHeader.appendChild(name);

        const subtitle = document.createElement('span');
        subtitle.className = 'vg-subtitle';
        subtitle.textContent = variant.bitrateLabel
          ? `${variant.bitrateLabel} • HLS Variant`
          : 'HLS Variant';

        left.appendChild(itemHeader);
        left.appendChild(subtitle);

        const right = document.createElement('div');
        right.className = 'vg-item-right';

        const size = document.createElement('span');
        size.className = 'vg-size';
        size.textContent = variant.resolution || variant.label;

        const arrowSvg = createArrowSvg();
        right.appendChild(size);
        right.appendChild(arrowSvg);

        btn.appendChild(left);
        btn.appendChild(right);

        btn.addEventListener('click', (e) => {
          e.stopPropagation();

          overlay.menuOpen = false;
          overlay.dropdown.classList.remove('open');
          overlay.container.classList.remove('active');

          const jobId = `job_${overlay.overlayId.slice(0, 8)}_${Date.now()}`;
          setPillProgress(overlay, 0, jobId);

          chrome.runtime
            .sendMessage({
              type: 'DOWNLOAD_MEDIA',
              jobId,
              overlayId: overlay.overlayId,
              url: variant.url,
              filename: variant.filename,
              mediaType: 'm3u8',
            } as ExtMessage)
            .then((res: DownloadResponse) => {
              if (!res?.ok && res?.error) {
                setPillStatus(overlay, `⚠ ${res.error}`, 3500, items.length);
              }
            })
            .catch(() => {
              setPillStatus(overlay, '⚠ Download Error', 3000, items.length);
            });
        });

        overlay.dropdown.appendChild(btn);
      }
      continue;
    }

    const btn = document.createElement('button');
    btn.className = 'vg-item';
    btn.type = 'button';

    const left = document.createElement('div');
    left.className = 'vg-item-left';

    const itemHeader = document.createElement('div');
    itemHeader.className = 'vg-item-header';

    const badge = document.createElement('span');
    badge.className = `vg-badge ${item.isMaster ? 'best' : ''}`;
    badge.textContent = item.isMaster ? 'BEST' : (item.type === 'm3u8' ? 'HLS' : item.type.toUpperCase());

    const name = document.createElement('span');
    name.className = 'vg-name';
    name.textContent = item.label || item.filename;

    itemHeader.appendChild(badge);
    itemHeader.appendChild(name);

    const subtitle = document.createElement('span');
    subtitle.className = 'vg-subtitle';
    subtitle.textContent = item.subtitle || item.filename;

    left.appendChild(itemHeader);
    left.appendChild(subtitle);

    const right = document.createElement('div');
    right.className = 'vg-item-right';

    const size = document.createElement('span');
    size.className = 'vg-size';
    size.textContent = item.type === 'm3u8' ? (item.isMaster ? 'Adaptive' : 'HLS') : (item.size ? formatBytes(item.size) : 'Video');

    const arrowSvg = createArrowSvg();
    right.appendChild(size);
    right.appendChild(arrowSvg);

    btn.appendChild(left);
    btn.appendChild(right);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();

      overlay.menuOpen = false;
      overlay.dropdown.classList.remove('open');
      overlay.container.classList.remove('active');

      const jobId = `job_${overlay.overlayId.slice(0, 8)}_${Date.now()}`;
      setPillProgress(overlay, 0, jobId);

      chrome.runtime
        .sendMessage({
          type: 'DOWNLOAD_MEDIA',
          jobId,
          overlayId: overlay.overlayId,
          url: item.url,
          filename: item.filename,
          mediaType: item.type,
        } as ExtMessage)
        .then((res: DownloadResponse) => {
          if (!res?.ok && res?.error) {
            setPillStatus(overlay, `⚠ ${res.error}`, 3500, items.length);
          }
        })
        .catch(() => {
          setPillStatus(overlay, '⚠ Download Error', 3000, items.length);
        });
    });

    overlay.dropdown.appendChild(btn);
  }

  overlay.dropdown.appendChild(overlay.toast);
}

function updateOverlay(overlay: VideoOverlay): void {
  const { video, host } = overlay;

  if (!video.isConnected) {
    destroyOverlay(video);
    return;
  }

  if (overlay.dismissed) {
    host.style.display = 'none';
    return;
  }

  // Auto-Hide Unbound Pills: do not show floating pill until video has boundMedia
  if (overlay.boundMedia.length === 0) {
    host.style.display = 'none';
    return;
  }

  const rect = video.getBoundingClientRect();
  const isVisible =
    rect.width >= MIN_WIDTH &&
    rect.height >= MIN_HEIGHT &&
    rect.bottom > 20 &&
    rect.top < window.innerHeight - 20 &&
    rect.right > 20 &&
    rect.left < window.innerWidth - 20;

  if (!isVisible) {
    host.style.display = 'none';
    return;
  }

  const mountTarget = document.fullscreenElement || document.documentElement;
  if (host.parentElement !== mountTarget) {
    mountTarget.appendChild(host);
  }

  const top = Math.max(8, Math.round(rect.top + 10));
  const right = Math.max(8, Math.round(window.innerWidth - rect.right + 10));

  host.style.display = 'block';
  host.style.top = `${top}px`;
  host.style.right = `${right}px`;

  const downloadableCount = overlay.boundMedia.reduce((acc, m) => {
    if (m.isDrm) return acc;
    return acc + (m.variants && m.variants.length > 0 ? m.variants.length : 1);
  }, 0);
  const displayCount = downloadableCount || overlay.boundMedia.length;

  if (!overlay.isDownloading && !overlay.activeStatusTimer) {
    overlay.countSpan.textContent = `(${displayCount})`;
  }
  renderDropdownItems(overlay, overlay.boundMedia);
}

function scheduleUpdateAll(): void {
  if (updatePositionsRaf !== null) return;
  updatePositionsRaf = requestAnimationFrame(() => {
    updatePositionsRaf = null;
    for (const overlay of overlays.values()) {
      updateOverlay(overlay);
    }
  });
}

function createOverlayForVideo(video: HTMLVideoElement): VideoOverlay {
  const overlayId = crypto.randomUUID();

  const host = document.createElement('div');
  host.setAttribute('data-vg-pill', overlayId);
  host.style.display = 'none';

  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = createOverlayStyles();

  const container = document.createElement('div');
  container.className = 'vg-container';

  const pill = document.createElement('div');
  pill.className = 'vg-pill';

  const progressBar = document.createElement('div');
  progressBar.className = 'vg-progress-fill';

  const mainBtn = document.createElement('button');
  mainBtn.className = 'vg-btn-main';
  mainBtn.type = 'button';
  mainBtn.title = 'Download Video';

  const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  iconSvg.setAttribute('viewBox', '0 0 20 20');
  iconSvg.setAttribute('class', 'vg-icon-arrow');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M10 2a1 1 0 0 1 1 1v8.586l2.293-2.293a1 1 0 1 1 1.414 1.414l-4 4a1 1 0 0 1-1.414 0l-4-4a1 1 0 1 1 1.414-1.414L9 11.586V3a1 1 0 0 1 1-1zm-6 14a1 1 0 0 1 1-1h10a1 1 0 1 1 0 2H5a1 1 0 0 1-1-1z'
  );
  iconSvg.appendChild(path);

  const spinner = document.createElement('div');
  spinner.className = 'vg-spinner';

  const labelSpan = document.createElement('span');
  labelSpan.className = 'vg-label';
  labelSpan.textContent = 'Download';

  const countSpan = document.createElement('span');
  countSpan.className = 'vg-count';
  countSpan.textContent = '(1)';

  mainBtn.appendChild(iconSvg);
  mainBtn.appendChild(spinner);
  mainBtn.appendChild(labelSpan);
  mainBtn.appendChild(countSpan);

  const sep = document.createElement('span');
  sep.className = 'vg-sep';

  const actionBtn = document.createElement('button');
  actionBtn.className = 'vg-btn-action';
  actionBtn.type = 'button';
  actionBtn.title = 'Dismiss for this video';
  actionBtn.textContent = '×';

  pill.appendChild(progressBar);
  pill.appendChild(mainBtn);
  pill.appendChild(sep);
  pill.appendChild(actionBtn);

  const dropdown = document.createElement('div');
  dropdown.className = 'vg-dropdown';

  const toast = document.createElement('div');
  toast.className = 'vg-toast';

  container.appendChild(pill);
  container.appendChild(dropdown);

  shadow.appendChild(style);
  shadow.appendChild(container);

  (document.fullscreenElement || document.documentElement).appendChild(host);

  const resizeObserver = new ResizeObserver(() => scheduleUpdateAll());
  resizeObserver.observe(video);

  const overlay: VideoOverlay = {
    overlayId,
    video,
    host,
    shadow,
    container,
    pill,
    progressBar,
    mainBtn,
    iconSvg,
    spinner,
    labelSpan,
    countSpan,
    actionBtn,
    dropdown,
    toast,
    resizeObserver,
    dismissed: false,
    menuOpen: false,
    isDownloading: false,
    currentJobId: null,
    canceledJobIds: new Set<string>(),
    activeStatusTimer: null,
    boundMedia: [],
  };

  overlaysById.set(overlayId, overlay);

  mainBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (overlay.isDownloading) return;
    overlay.menuOpen = !overlay.menuOpen;
    overlay.dropdown.classList.toggle('open', overlay.menuOpen);
    overlay.container.classList.toggle('active', overlay.menuOpen);
  });

  actionBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();

    if (overlay.isDownloading) {
      const jobId = overlay.currentJobId;
      if (jobId) {
        overlay.canceledJobIds.add(jobId);
      }

      chrome.runtime
        .sendMessage({
          type: 'CANCEL_DOWNLOAD',
          jobId: jobId || '',
          overlayId: overlay.overlayId,
        } as ExtMessage)
        .catch(() => {});

      setPillStatus(overlay, '✕ Cancelled', 2000, overlay.boundMedia.length);
      return;
    }

    overlay.dismissed = true;
    overlay.host.style.display = 'none';
  });

  // Track video activity to attribute subsequent HLS streams (Rule B)
  const onVideoActive = () => {
    lastActiveVideo = video;
    if (bindDirectMediaIfPresent(overlay)) {
      updateOverlay(overlay);
    }
  };

  video.addEventListener('loadstart', onVideoActive);
  video.addEventListener('play', onVideoActive);
  video.addEventListener('playing', onVideoActive);
  video.addEventListener('loadedmetadata', scheduleUpdateAll);

  // Check Rule A immediately upon creation
  bindDirectMediaIfPresent(overlay);

  return overlay;
}

function destroyOverlay(video: HTMLVideoElement): void {
  const overlay = overlays.get(video);
  if (!overlay) return;
  if (overlay.activeStatusTimer) {
    clearTimeout(overlay.activeStatusTimer);
  }
  overlay.resizeObserver.disconnect();
  overlay.host.remove();
  overlaysById.delete(overlay.overlayId);
  overlays.delete(video);
  if (lastActiveVideo === video) {
    lastActiveVideo = null;
  }
}

function scanVideos(): void {
  const videos = document.querySelectorAll('video');
  videos.forEach((video) => {
    if (!overlays.has(video)) {
      const overlay = createOverlayForVideo(video);
      overlays.set(video, overlay);
    }
  });

  for (const video of overlays.keys()) {
    if (!video.isConnected) {
      destroyOverlay(video);
    }
  }

  scheduleUpdateAll();
}

function findTargetOverlay(msg: { overlayId?: string; jobId?: string }): VideoOverlay | undefined {
  if (msg.overlayId && overlaysById.has(msg.overlayId)) {
    return overlaysById.get(msg.overlayId);
  }
  if (msg.jobId) {
    for (const overlay of overlays.values()) {
      if (overlay.currentJobId === msg.jobId) {
        return overlay;
      }
    }
  }
  return undefined;
}

function parseSrcsetBestUrl(srcset: string): string | undefined {
  if (!srcset) return undefined;
  const entries = srcset.split(',').map((s) => s.trim()).filter(Boolean);
  let bestUrl: string | undefined;
  let maxWeight = 0;

  for (const entry of entries) {
    const parts = entry.split(/\s+/);
    const url = parts[0];
    if (!url) continue;
    let weight = 1;
    if (parts[1]) {
      const matchW = parts[1].match(/^(\d+)w$/i);
      const matchX = parts[1].match(/^([\d.]+)x$/i);
      if (matchW) weight = parseInt(matchW[1], 10);
      else if (matchX) weight = parseFloat(matchX[1]) * 1000;
    }
    if (weight >= maxWeight) {
      maxWeight = weight;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function extractExtensionFromUrl(url: string): string {
  try {
    const parsed = new URL(url, window.location.href);
    const pathname = parsed.pathname;
    const match = pathname.match(/\.(jpg|jpeg|png|webp|avif|gif|bmp|tiff)$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      return ext === 'jpeg' ? 'jpg' : ext;
    }
  } catch {}
  return 'jpg';
}

function scanPageImages(): ScannedImage[] {
  const scanned: ScannedImage[] = [];
  const seenUrls = new Set<string>();

  function addImage(rawUrl: string, width: number, height: number, alt?: string): void {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return;
    if (/\.svg(\?|$|#)/i.test(trimmed)) return;

    let absUrl: string;
    try {
      absUrl = new URL(trimmed, window.location.href).href;
    } catch {
      return;
    }

    if (seenUrls.has(absUrl)) return;
    seenUrls.add(absUrl);

    const ext = extractExtensionFromUrl(absUrl);
    scanned.push({
      url: absUrl,
      width: Math.round(width) || 300,
      height: Math.round(height) || 300,
      alt: alt ? alt.trim().slice(0, 80) : undefined,
      ext: ext.toUpperCase(),
    });
  }

  // 1. Scan <picture><source srcset="..."> elements
  const pictureElements = Array.from(document.querySelectorAll('picture'));
  for (const pic of pictureElements) {
    const sources = Array.from(pic.querySelectorAll('source'));
    let bestSourceUrl: string | undefined;
    for (const src of sources) {
      const srcset = src.srcset || src.getAttribute('data-srcset');
      if (srcset) {
        const candidate = parseSrcsetBestUrl(srcset);
        if (candidate) bestSourceUrl = candidate;
      }
    }
    const imgInside = pic.querySelector('img');
    const rect = pic.getBoundingClientRect();
    const w = imgInside?.naturalWidth || rect.width || 300;
    const h = imgInside?.naturalHeight || rect.height || 300;
    if (bestSourceUrl) {
      addImage(bestSourceUrl, w, h, imgInside?.alt);
    }
  }

  // 2. Scan <img> elements
  const imgElements = Array.from(document.querySelectorAll('img'));
  for (const img of imgElements) {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const rect = img.getBoundingClientRect();

    // Smarter Size Filter:
    // Only drop if BOTH naturalWidth > 0 && naturalWidth < 200 (or naturalHeight > 0 && naturalHeight < 200)
    if (nw > 0 && nw < 200) continue;
    if (nh > 0 && nh < 200) continue;

    // Check lazy-loaded candidate attributes:
    const lazySrc =
      img.dataset.src ||
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-srcset') ||
      img.srcset;

    if (nw === 0) {
      // Lazy-loaded / not yet decoded:
      const hasLazyCandidate = Boolean(lazySrc);
      const isRenderedSufficiently = rect.width >= 150 || rect.height >= 150;
      if (!hasLazyCandidate && !isRenderedSufficiently) {
        continue;
      }
    }

    // Pick highest resolution from srcset if available, otherwise currentSrc || src || dataset
    const bestSrcsetUrl = img.srcset
      ? parseSrcsetBestUrl(img.srcset)
      : (img.getAttribute('data-srcset') ? parseSrcsetBestUrl(img.getAttribute('data-srcset')!) : undefined);

    const candidateUrl =
      bestSrcsetUrl ||
      img.currentSrc ||
      img.src ||
      img.dataset.src ||
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src');

    if (candidateUrl) {
      const w = nw > 0 ? nw : (rect.width > 0 ? rect.width : 300);
      const h = nh > 0 ? nh : (rect.height > 0 ? rect.height : 300);
      addImage(candidateUrl, w, h, img.alt);
    }
  }

  // 3. Scan elements with CSS background-image
  const allElements = Array.from(document.querySelectorAll('*'));
  for (const el of allElements) {
    if (
      el.tagName === 'IMG' ||
      el.tagName === 'PICTURE' ||
      el.tagName === 'SOURCE' ||
      el.tagName === 'SCRIPT' ||
      el.tagName === 'STYLE' ||
      el.tagName === 'SVG' ||
      el.tagName === 'NOSCRIPT'
    ) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 150 || rect.height < 150) continue;

    const bg = window.getComputedStyle(el).backgroundImage;
    if (!bg || bg === 'none') continue;

    const match = bg.match(/url\((['"]?)(.*?)\1\)/i);
    if (match && match[2]) {
      const url = match[2];
      addImage(
        url,
        rect.width,
        rect.height,
        (el as HTMLElement).title || (el as HTMLElement).getAttribute('aria-label') || undefined
      );
    }
  }

  // Sort largest resolution (width * height) first
  scanned.sort((a, b) => b.width * b.height - a.width * a.height);
  return scanned;
}

// 1. Frame-scoped media detection pushed from background.ts
chrome.runtime.onMessage.addListener(
  (message: ExtMessage, sender, sendResponse: (res?: any) => void) => {
    if (message.type === 'SCAN_PAGE_IMAGES') {
      const images = scanPageImages();
      sendResponse({ images });
      return false;
    }
  if (message.type === 'MEDIA_DETECTED') {
    frameMediaMap.set(message.media.url, message.media);
    for (const overlay of overlays.values()) {
      const idx = overlay.boundMedia.findIndex((m) => m.url === message.media.url);
      if (idx >= 0) {
        overlay.boundMedia[idx] = message.media;
        updateOverlay(overlay);
      }
    }
    bindMseStreamToAppropriateVideo(message.media);
    return;
  }

  if (message.type === 'DOWNLOAD_PROGRESS') {
    const target = findTargetOverlay(message);
    if (!target) return;

    if (message.jobId && target.canceledJobIds.has(message.jobId)) {
      return;
    }
    if (target.currentJobId && target.currentJobId !== message.jobId) {
      return;
    }

    setPillProgress(target, message.percent, message.jobId);
    return;
  }

  if (message.type === 'DOWNLOAD_CANCELED') {
    const target = findTargetOverlay(message);
    if (!target) return;

    if (message.jobId) {
      target.canceledJobIds.add(message.jobId);
    }
    setPillStatus(target, '✕ Cancelled', 2000, target.boundMedia.length);
    return;
  }

  if (message.type === 'DOWNLOAD_COMPLETE') {
    const target = findTargetOverlay(message);
    if (!target) return;

    setPillStatus(target, '✓ Saved', 3000, target.boundMedia.length);
    if (message.crc32) {
      showToast(target, `CRC32: ${message.crc32}`, 3000);
    }
    return;
  }

  if (message.type === 'DOWNLOAD_ERROR') {
    const target = findTargetOverlay(message);
    if (!target) return;

    if (message.jobId && target.canceledJobIds.has(message.jobId)) {
      return;
    }
    const isDrm = /drm/i.test(message.error);
    const isCancel = /cancel/i.test(message.error);
    const label = isCancel ? '✕ Cancelled' : (isDrm ? '⚠ DRM Protected' : '⚠ Error');
    setPillStatus(target, label, 3500, target.boundMedia.length);
    return;
  }
});

// Close open dropdowns when clicking outside
document.addEventListener('click', () => {
  for (const overlay of overlays.values()) {
    if (overlay.menuOpen) {
      overlay.menuOpen = false;
      overlay.dropdown.classList.remove('open');
      overlay.container.classList.remove('active');
    }
  }
});

// Scroll, resize, and fullscreen listeners
window.addEventListener('scroll', scheduleUpdateAll, true);
window.addEventListener('resize', scheduleUpdateAll, { passive: true });
document.addEventListener('fullscreenchange', scheduleUpdateAll);

// MutationObserver for dynamic video elements
const observer = new MutationObserver(() => {
  scanVideos();
});

if (document.documentElement) {
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

// Initial hydration from background (scoped strictly to this frame)
chrome.runtime
  .sendMessage({ type: 'GET_TAB_MEDIA' } as ExtMessage)
  .then((res?: { media?: DetectedMedia[] }) => {
    if (res?.media && Array.isArray(res.media)) {
      for (const item of res.media) {
        frameMediaMap.set(item.url, item);
      }
      scanVideos();
      // Bind already-detected MSE streams
      for (const item of res.media) {
        bindMseStreamToAppropriateVideo(item);
      }
    } else {
      scanVideos();
    }
  })
  .catch(() => {
    scanVideos();
  });
