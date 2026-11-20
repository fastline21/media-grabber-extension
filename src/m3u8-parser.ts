import { sanitizeFilename } from './types';

export interface HlsVariantOption {
  url: string;
  bandwidth: number;
  resolution?: string;
  height?: number;
  label: string;
  bitrateLabel: string;
  filename: string;
  isBest?: boolean;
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

export function detectDrmMarkers(text: string): string | undefined {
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

export function formatBitrate(bandwidth: number): string {
  if (bandwidth <= 0 || !Number.isFinite(bandwidth)) return '';
  if (bandwidth >= 1_000_000) {
    const mbps = (bandwidth / 1_000_000).toFixed(1);
    return `${mbps} Mbps`;
  }
  return `${Math.round(bandwidth / 1_000)} kbps`;
}

export function resolutionToLabel(width?: number, height?: number, bandwidth = 0): string {
  if (height) {
    if (height >= 2160) return '4K';
    if (height >= 1440) return '1440p';
    if (height >= 1080) return '1080p';
    if (height >= 720) return '720p';
    if (height >= 480) return '480p';
    if (height >= 360) return '360p';
    if (height >= 240) return '240p';
    return `${height}p`;
  }
  if (bandwidth >= 4_000_000) return 'FHD';
  if (bandwidth >= 2_000_000) return 'HD';
  if (bandwidth >= 800_000) return 'SD';
  return 'HLS';
}

export function parseMasterPlaylistVariants(
  text: string,
  baseUrl: string,
  pageTitle?: string
): HlsVariantOption[] {
  const lines = text.split(/\r?\n/);
  const rawVariants: Array<{
    url: string;
    bandwidth: number;
    resolution?: string;
    height?: number;
    width?: number;
  }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    const bandwidth = parseInt(attrs['BANDWIDTH'] || '0', 10) || 0;
    const resolution = attrs['RESOLUTION'];

    let width: number | undefined;
    let height: number | undefined;
    if (resolution && resolution.includes('x')) {
      const [w, h] = resolution.split('x').map((n) => parseInt(n, 10));
      if (!Number.isNaN(w)) width = w;
      if (!Number.isNaN(h)) height = h;
    }

    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const cand = lines[j].trim();
      if (!cand || cand.startsWith('#')) continue;
      uri = cand;
      i = j;
      break;
    }

    if (uri) {
      rawVariants.push({
        url: resolveUrl(baseUrl, uri),
        bandwidth,
        resolution,
        width,
        height,
      });
    }
  }

  // Deduplicate by resolved absolute URL
  const seenUrls = new Set<string>();
  const deduplicated = rawVariants.filter((v) => {
    if (seenUrls.has(v.url)) return false;
    seenUrls.add(v.url);
    return true;
  });

  // Sort: highest resolution height first, then highest bandwidth
  deduplicated.sort((a, b) => {
    const hA = a.height || 0;
    const hB = b.height || 0;
    if (hB !== hA) return hB - hA;
    return b.bandwidth - a.bandwidth;
  });

  const cleanTitle = (pageTitle || '').replace(/\s+/g, ' ').trim().slice(0, 60);

  return deduplicated.map((v, idx) => {
    const label = resolutionToLabel(v.width, v.height, v.bandwidth);
    const bitrateLabel = formatBitrate(v.bandwidth);
    const filenameLabel = label ? ` [${label}]` : '';
    const filename = sanitizeFilename(
      cleanTitle ? `${cleanTitle}${filenameLabel}` : `video_${label}_${Date.now()}`,
      '.mp4'
    );

    return {
      url: v.url,
      bandwidth: v.bandwidth,
      resolution: v.resolution,
      height: v.height,
      label,
      bitrateLabel,
      filename,
      isBest: idx === 0,
    };
  });
}

