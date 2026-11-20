import { HlsVariantOption } from './m3u8-parser';

export type MediaType = 'm3u8' | 'mp4' | 'webm' | 'mkv' | 'mov' | 'other';

export interface DetectedMedia {
  url: string;
  type: MediaType;
  contentType: string;
  size?: number;
  tabId: number;
  frameId: number;
  headers: Record<string, string>;
  timestamp: number;
  filename: string;
  label?: string;
  subtitle?: string;
  isMaster?: boolean;
  isDrm?: boolean;
  drmReason?: string;
  variants?: HlsVariantOption[];
}

export interface ScannedImage {
  url: string;
  width: number;
  height: number;
  alt?: string;
  ext: string;
}

export type DownloadStatus = 'downloading' | 'completed' | 'error' | 'canceled';

export interface ActiveDownloadItem {
  jobId: string;
  tabId: number;
  overlayId?: string;
  url?: string;
  filename: string;
  percent: number;
  status: DownloadStatus;
  crc32?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

export type ExtMessage =
  | { type: 'GET_TAB_MEDIA'; tabId?: number }
  | { type: 'GET_ACTIVE_DOWNLOADS' }
  | {
      type: 'DOWNLOAD_IMAGE_WITH_CRC';
      url: string;
      headers?: Record<string, string>;
    }
  | { type: 'CLEAR_COMPLETED_DOWNLOADS'; jobId?: string }
  | { type: 'ACTIVE_DOWNLOADS_UPDATED'; downloads: ActiveDownloadItem[] }
  | { type: 'SCAN_PAGE_IMAGES' }
  | {
      type: 'DOWNLOAD_IMAGE';
      url: string;
      filename?: string;
      referer?: string;
    }
  | {
      type: 'DOWNLOAD_IMAGES';
      images: Array<{ url: string; filename?: string; referer?: string }>;
    }
  | { type: 'MEDIA_DETECTED'; media: DetectedMedia; allMedia: DetectedMedia[] }
  | {
      type: 'DOWNLOAD_MEDIA';
      jobId: string;
      overlayId?: string;
      url: string;
      filename: string;
      mediaType: MediaType;
      tabId?: number;
    }
  | {
      type: 'CANCEL_DOWNLOAD';
      jobId: string;
      overlayId?: string;
      tabId?: number;
    }
  | {
      type: 'START_OFFSCREEN_HLS_DOWNLOAD';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      filename: string;
      headers?: Record<string, string>;
      concurrency?: number;
    }
  | {
      type: 'DOWNLOAD_PROGRESS';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      percent: number;
      downloadedSegments: number;
      totalSegments: number;
    }
  | {
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      blobUrl: string;
      filename: string;
      crc32?: string;
    }
  | {
      type: 'OFFSCREEN_DOWNLOAD_ERROR';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      error: string;
      isCancelled?: boolean;
    }
  | {
      type: 'REVOKE_BLOB_URL';
      blobUrl: string;
    }
  | {
      type: 'DOWNLOAD_COMPLETE';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      filename: string;
      crc32?: string;
    }
  | {
      type: 'DOWNLOAD_CANCELED';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url?: string;
    }
  | {
      type: 'DOWNLOAD_ERROR';
      jobId: string;
      overlayId?: string;
      tabId: number;
      url: string;
      error: string;
    };

export interface DownloadResponse {
  ok: boolean;
  jobId?: string;
  downloadId?: number;
  error?: string;
}

export interface OffscreenImageResponse {
  ok: boolean;
  blobUrl?: string;
  crc32?: string;
  mimeType?: string;
  error?: string;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0 || !Number.isFinite(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function sanitizeFilename(name: string, ext: string): string {
  const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`;
  let base = name;
  if (base.toLowerCase().endsWith(normalizedExt.toLowerCase())) {
    base = base.slice(0, -normalizedExt.length);
  }

  // Preserve existing [CRC32] tag without slicing it
  let crcTag = '';
  const crcMatch = /\s*\[([0-9A-Fa-f]{8})\]\s*$/.exec(base);
  if (crcMatch) {
    crcTag = ` [${crcMatch[1].toUpperCase()}]`;
    base = base.slice(0, crcMatch.index);
  }

  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  const finalBase = (cleaned || 'video') + crcTag;
  return `${finalBase}${normalizedExt}`;
}

export function extractQualityHint(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const pathAndQuery = `${parsed.pathname} ${parsed.search}`;

    const match = /(?:^|[^a-z0-9])(4k|2160p?|1440p?|1080p?|fhd|720p?|hd|480p?|360p?|240p?|master)(?:[^a-z0-9]|$)/i.exec(pathAndQuery);
    if (match) {
      return match[1].toUpperCase();
    }
  } catch {}
  return undefined;
}

export function extractBasename(url: string): string {
  try {
    const parsed = new URL(url);
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length > 0) {
      return decodeURIComponent(segs[segs.length - 1]);
    }
  } catch {}
  return 'stream';
}

export function getFileExtensionFromUrlOrType(url: string, type: MediaType, contentType?: string): string {
  try {
    const parsed = new URL(url);
    const match = /\.([a-z0-9]{3,4})(\?|$|#)/i.exec(parsed.pathname);
    if (match) {
      const parsedExt = match[1].toLowerCase();
      if (['mp4', 'webm', 'mkv', 'mov', 'flv', 'avi', 'm4v', 'ts'].includes(parsedExt)) {
        if (type === 'm3u8') return '.mp4';
        return `.${parsedExt}`;
      }
    }
  } catch {}

  const ct = (contentType || '').toLowerCase().split(';')[0].trim();
  if (ct === 'video/webm') return '.webm';
  if (ct === 'video/x-matroska') return '.mkv';
  if (ct === 'video/quicktime') return '.mov';
  if (ct === 'video/mp4') return '.mp4';

  if (type === 'm3u8') return '.mp4';
  if (type === 'webm') return '.webm';
  if (type === 'mkv') return '.mkv';
  if (type === 'mov') return '.mov';

  return '.mp4';
}

export function buildMediaLabelAndFilename(
  url: string,
  type: MediaType,
  pageTitle?: string,
  isFirstM3u8 = false,
  contentType?: string
): { filename: string; label: string; subtitle: string; isMaster: boolean } {
  const ext = getFileExtensionFromUrlOrType(url, type, contentType);
  const basename = extractBasename(url);
  const quality = extractQualityHint(url);
  const isMaster =
    type === 'm3u8' &&
    (/master|playlist|manifest/i.test(basename) || isFirstM3u8);

  let subtitle = basename;
  try {
    const parsed = new URL(url);
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 2) {
      subtitle = `${segs[segs.length - 2]}/${segs[segs.length - 1]}`;
    }
  } catch {}

  const cleanTitle = (pageTitle || '').replace(/\s+/g, ' ').trim().slice(0, 60);

  let labelTag = '';
  if (isMaster) {
    labelTag = 'AUTO / BEST';
  } else if (quality) {
    labelTag = quality;
  } else {
    labelTag = basename.replace(/\.(m3u8|mp4|webm|ts|m4s|mkv|mov)$/i, '');
  }

  let fullFilename = '';
  if (cleanTitle) {
    fullFilename = `${cleanTitle} [${labelTag}]`;
  } else {
    fullFilename = `${labelTag}_${Date.now()}`;
  }

  return {
    filename: sanitizeFilename(fullFilename, ext),
    label: cleanTitle ? `${cleanTitle} [${labelTag}]` : labelTag,
    subtitle,
    isMaster,
  };
}

export function getFilenameFromUrl(url: string, type: MediaType, title?: string, contentType?: string): string {
  const info = buildMediaLabelAndFilename(url, type, title, false, contentType);
  return info.filename;
}
