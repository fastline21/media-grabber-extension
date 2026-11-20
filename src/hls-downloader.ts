import muxjs from 'mux.js';
import { sanitizeFilename } from './types';
import { computePartsCrc32 } from './crc32';

export class DrmProtectedError extends Error {
  constructor(message = 'DRM Protected (Unsupported)') {
    super(message);
    this.name = 'DrmProtectedError';
  }
}

interface HlsVariant {
  url: string;
  bandwidth: number;
}

interface HlsKeyInfo {
  method: string;
  uri?: string;
  iv?: Uint8Array;
}

interface HlsSegment {
  url: string;
  sequence: number;
  byteRange?: { length: number; offset: number };
  key?: HlsKeyInfo;
  mapUrl?: string;
}

const DRM_KEYFORMAT_PATTERNS = [
  /widevine/i,
  /playready/i,
  /fairplay/i,
  /com\.apple\.streamingkeydelivery/i,
  /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i,
  /9a04f079-9840-4286-ab92-e65be0885f95/i,
  /94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i,
];

const DRM_METHODS = new Set([
  'SAMPLE-AES',
  'SAMPLE-AES-CTR',
  'SAMPLE-AES-CENC',
]);

function parseAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(input)) !== null) {
    const key = match[1];
    const val = match[3] !== undefined ? match[3] : match[4];
    attrs[key] = val.trim();
  }
  return attrs;
}

function resolveUrl(base: string, relativeOrAbsolute: string): string {
  try {
    return new URL(relativeOrAbsolute, base).href;
  } catch {
    return relativeOrAbsolute;
  }
}

function parseHexIv(hexStr: string): Uint8Array | undefined {
  const clean = hexStr.replace(/^0x/i, '').padStart(32, '0');
  if (clean.length !== 32 || !/^[0-9a-f]+$/i.test(clean)) return undefined;
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return iv;
}

function sequenceToIv(seq: number): Uint8Array {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, seq >>> 0, false);
  view.setUint32(8, Math.floor(seq / 0x100000000) >>> 0, false);
  return iv;
}

export function detectDrmInPlaylistText(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
      const method = (attrs['METHOD'] || '').toUpperCase();
      const keyFormat = attrs['KEYFORMAT'] || '';
      const uri = attrs['URI'] || '';

      if (DRM_METHODS.has(method)) {
        return `DRM Protected (${method})`;
      }
      for (const pattern of DRM_KEYFORMAT_PATTERNS) {
        if (pattern.test(keyFormat) || pattern.test(uri)) {
          return 'DRM Protected (Widevine/FairPlay/PlayReady)';
        }
      }
    }
  }
  return undefined;
}

export function selectHighestVariant(text: string, baseUrl: string): string {
  const lines = text.split(/\r?\n/);
  const variants: HlsVariant[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    const bandwidth = parseInt(attrs['BANDWIDTH'] || '0', 10) || 0;

    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const cand = lines[j].trim();
      if (!cand || cand.startsWith('#')) continue;
      uri = cand;
      i = j;
      break;
    }

    if (uri) {
      variants.push({
        url: resolveUrl(baseUrl, uri),
        bandwidth,
      });
    }
  }

  if (variants.length === 0) return baseUrl;
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return variants[0].url;
}

interface ParsedMediaPlaylist {
  segments: HlsSegment[];
  isFmp4: boolean;
}

export function parseMediaPlaylist(text: string, baseUrl: string): ParsedMediaPlaylist {
  const drm = detectDrmInPlaylistText(text);
  if (drm) {
    throw new DrmProtectedError(drm);
  }

  const lines = text.split(/\r?\n/);
  const segments: HlsSegment[] = [];
  let mediaSequence = 0;
  let currentKey: HlsKeyInfo | undefined;
  let currentMapUrl: string | undefined;
  let pendingByteRange: { length: number; offset: number } | undefined;
  let lastByteRangeEnd = 0;
  let isFmp4 = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs['METHOD'] || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = undefined;
      } else {
        currentKey = {
          method,
          uri: attrs['URI'] ? resolveUrl(baseUrl, attrs['URI']) : undefined,
          iv: attrs['IV'] ? parseHexIv(attrs['IV']) : undefined,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs['URI']) {
        currentMapUrl = resolveUrl(baseUrl, attrs['URI']);
        isFmp4 = true;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const spec = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      const [lenStr, offStr] = spec.split('@');
      const length = parseInt(lenStr, 10);
      const offset = offStr !== undefined ? parseInt(offStr, 10) : lastByteRangeEnd;
      if (!Number.isNaN(length) && !Number.isNaN(offset)) {
        pendingByteRange = { length, offset };
        lastByteRangeEnd = offset + length;
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    const segUrl = resolveUrl(baseUrl, line);
    if (/\.(m4s|mp4)(\?|$)/i.test(segUrl)) {
      isFmp4 = true;
    }

    segments.push({
      url: segUrl,
      sequence: mediaSequence + segments.length,
      byteRange: pendingByteRange,
      key: currentKey,
      mapUrl: currentMapUrl,
    });

    pendingByteRange = undefined;
  }

  return { segments, isFmp4 };
}

async function fetchWithRetry(
  url: string,
  range?: { length: number; offset: number },
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const headers: Record<string, string> = {};
  if (range) {
    headers['Range'] = `bytes=${range.offset}-${range.offset + range.length - 1}`;
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      const res = await fetch(url, { headers, credentials: 'include', signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.arrayBuffer();
    } catch (err) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      lastError = err;
      if (attempt < 3) {
        const delay = Math.round(300 * Math.pow(2, attempt) + Math.random() * 100);
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, delay);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  }
  throw lastError;
}

async function decryptAes128(
  data: ArrayBuffer,
  keyBuffer: ArrayBuffer,
  iv: Uint8Array
): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuffer,
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );
  return await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: new Uint8Array(iv) },
    cryptoKey,
    data
  );
}

/**
 * Transmuxes MPEG-TS segment buffers to a valid MP4 container using mux.js.
 * Falls back to raw MPEG-TS if transmuxer fails or produces empty output.
 */
function transmuxTsToMp4(tsSegments: ArrayBuffer[]): { parts: BlobPart[]; mimeType: string; ext: string } {
  try {
    const transmuxer = new (muxjs as any).mp4.Transmuxer({
      remux: true,
      keepOriginalTimestamps: true,
    });

    const initSegments: Uint8Array[] = [];
    const mediaSegments: Uint8Array[] = [];

    transmuxer.on('data', (segment: any) => {
      if (segment.initSegment && segment.initSegment.byteLength > 0) {
        initSegments.push(new Uint8Array(segment.initSegment));
      }
      if (segment.data && segment.data.byteLength > 0) {
        mediaSegments.push(new Uint8Array(segment.data));
      }
    });

    for (const seg of tsSegments) {
      transmuxer.push(new Uint8Array(seg));
    }
    transmuxer.flush();

    if (initSegments.length > 0 && mediaSegments.length > 0) {
      const parts: BlobPart[] = [...initSegments, ...mediaSegments] as BlobPart[];
      return { parts, mimeType: 'video/mp4', ext: '.mp4' };
    }
  } catch (err) {
    console.warn('mux.js transmuxing failed, falling back to raw .ts container:', err);
  }

  // Safe Fallback: raw TS
  const parts: BlobPart[] = tsSegments as BlobPart[];
  return { parts, mimeType: 'video/mp2t', ext: '.ts' };
}

export interface HlsDownloadOptions {
  playlistUrl: string;
  filename: string;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { percent: number; downloadedSegments: number; totalSegments: number }) => void;
}

export async function downloadHls(
  options: HlsDownloadOptions
): Promise<{ blob: Blob; filename: string; crc32: string }> {
  const { playlistUrl, filename, concurrency = 6, signal, onProgress } = options;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  let currentUrl = playlistUrl;
  const initRes = await fetch(currentUrl, { credentials: 'include', signal });
  if (!initRes.ok) {
    throw new Error(`Failed to fetch playlist (HTTP ${initRes.status})`);
  }
  let playlistText = await initRes.text();

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  // 1. DRM check on initial playlist
  const initialDrm = detectDrmInPlaylistText(playlistText);
  if (initialDrm) {
    throw new DrmProtectedError(initialDrm);
  }

  // 2. Master playlist handling: pick highest bandwidth variant
  if (playlistText.includes('#EXT-X-STREAM-INF')) {
    currentUrl = selectHighestVariant(playlistText, currentUrl);
    const mediaRes = await fetch(currentUrl, { credentials: 'include', signal });
    if (!mediaRes.ok) {
      throw new Error(`Failed to fetch media playlist (HTTP ${mediaRes.status})`);
    }
    playlistText = await mediaRes.text();
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  // 3. Parse media playlist
  const { segments, isFmp4 } = parseMediaPlaylist(playlistText, currentUrl);
  if (segments.length === 0) {
    throw new Error('No video segments found in playlist');
  }

  const total = segments.length;
  const results: Array<ArrayBuffer | null> = new Array(total).fill(null);
  const keyCache = new Map<string, Promise<ArrayBuffer>>();
  const mapCache = new Map<string, Promise<ArrayBuffer>>();

  const getKeyBuffer = (uri: string): Promise<ArrayBuffer> => {
    let cached = keyCache.get(uri);
    if (!cached) {
      cached = fetchWithRetry(uri, undefined, signal);
      keyCache.set(uri, cached);
    }
    return cached;
  };

  const getMapBuffer = (uri: string): Promise<ArrayBuffer> => {
    let cached = mapCache.get(uri);
    if (!cached) {
      cached = fetchWithRetry(uri, undefined, signal);
      mapCache.set(uri, cached);
    }
    return cached;
  };

  let completed = 0;
  let nextIndex = 0;
  let firstError: unknown = null;
  let lastReportTime = 0;

  const emitProgress = (force = false) => {
    if (signal?.aborted) return;
    const now = Date.now();
    if (force || now - lastReportTime >= 250 || completed === total) {
      lastReportTime = now;
      const percent = Math.min(99, Math.floor((completed / total) * 100));
      onProgress?.({
        percent,
        downloadedSegments: completed,
        totalSegments: total,
      });
    }
  };

  emitProgress(true);

  // 4. Concurrent segment worker pool with strict signal checks
  const worker = async () => {
    while (!firstError && !signal?.aborted) {
      const idx = nextIndex++;
      if (idx >= total) break;

      const seg = segments[idx];
      try {
        let buf = await fetchWithRetry(seg.url, seg.byteRange, signal);

        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        if (seg.key) {
          if (seg.key.method === 'AES-128' && seg.key.uri) {
            const keyBuf = await getKeyBuffer(seg.key.uri);
            const iv = seg.key.iv || sequenceToIv(seg.sequence);
            buf = await decryptAes128(buf, keyBuf, iv);
          } else if (seg.key.method !== 'NONE') {
            throw new DrmProtectedError(`DRM Protected (${seg.key.method})`);
          }
        }

        results[idx] = buf;
        completed++;
        emitProgress();
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  };

  const pool = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(pool);

  if (signal?.aborted) {
    throw new DOMException('Download cancelled', 'AbortError');
  }
  if (firstError) {
    throw firstError;
  }

  // 5. Assemble Blob in exact sequence
  let finalParts: BlobPart[];
  let finalMimeType: string;
  let finalExt: string;

  if (isFmp4) {
    // fMP4 HLS Stream: fetch init segment, prepend to media segments, output .mp4
    finalParts = [];
    let lastMapUrl: string | undefined;

    for (let i = 0; i < total; i++) {
      const seg = segments[i];
      if (seg.mapUrl && seg.mapUrl !== lastMapUrl) {
        const mapBuf = await getMapBuffer(seg.mapUrl);
        finalParts.push(mapBuf);
        lastMapUrl = seg.mapUrl;
      }
      const buf = results[i];
      if (buf) {
        finalParts.push(buf);
      }
    }

    finalMimeType = 'video/mp4';
    finalExt = '.mp4';
  } else {
    // MPEG-TS HLS Stream: lossless remux via mux.js into MP4 (with safe raw .ts fallback)
    const validBuffers: ArrayBuffer[] = [];
    for (let i = 0; i < total; i++) {
      const buf = results[i];
      if (buf) validBuffers.push(buf);
    }

    const transmuxed = transmuxTsToMp4(validBuffers);
    finalParts = transmuxed.parts;
    finalMimeType = transmuxed.mimeType;
    finalExt = transmuxed.ext;
  }

  const crc32Hex = computePartsCrc32(finalParts);
  const baseCleanName = filename
    .replace(/\s*\[[0-9A-Fa-f]{8}\]/g, '')
    .replace(/\.(m3u8|mp4|webm|ts|m4s|mkv|mov)$/i, '');
  const finalFilename = sanitizeFilename(`${baseCleanName} [${crc32Hex}]`, finalExt);

  const blob = new Blob(finalParts, { type: finalMimeType });
  return { blob, filename: finalFilename, crc32: crc32Hex };
}
