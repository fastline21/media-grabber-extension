import {
  ActiveDownloadItem,
  DetectedMedia,
  DownloadResponse,
  DownloadStatus,
  ExtMessage,
  MediaType,
  OffscreenImageResponse,
  buildMediaLabelAndFilename,
  getFileExtensionFromUrlOrType,
  sanitizeFilename,
} from './types';
import { detectDrmMarkers, parseMasterPlaylistVariants } from './m3u8-parser';

// In-memory cache for request headers (Referer, Origin, User-Agent) keyed by URL
const requestHeadersMap = new Map<string, { headers: Record<string, string>; time: number }>();

// Tracking playlists that have already been inspected for variants & DRM
const inspectedPlaylists = new Set<string>();

function getHeadersForUrl(url: string): Record<string, string> {
  const direct = requestHeadersMap.get(url);
  if (direct && Object.keys(direct.headers).length > 0) return direct.headers;
  try {
    const targetHost = new URL(url).hostname;
    for (const [reqUrl, data] of requestHeadersMap.entries()) {
      try {
        if (new URL(reqUrl).hostname === targetHost && Object.keys(data.headers).length > 0) {
          return data.headers;
        }
      } catch {}
    }
  } catch {}
  return {};
}

// Tracking active HLS download jobs strictly by jobId:
// jobId -> { tabId, overlayId?, url, filename, ruleId?, blobUrl? }
const activeHlsJobs = new Map<
  string,
  { tabId: number; overlayId?: string; url: string; filename: string; ruleId?: number; blobUrl?: string }
>();

// Map downloadId -> blobUrl for cleanup after completion
const downloadBlobMap = new Map<number, string>();

let dnrRuleCounter = 2000;

function cleanupOldHeaders(): void {
  const now = Date.now();
  for (const [url, data] of requestHeadersMap.entries()) {
    if (now - data.time > 60_000) {
      requestHeadersMap.delete(url);
    }
  }
}

let creatingOffscreenPromise: Promise<void> | null = null;

// Ensure offscreen document exists
async function ensureOffscreenDocument(): Promise<void> {
  const offscreen = (chrome as any).offscreen;
  if (!offscreen) return;
  if (await offscreen.hasDocument()) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = (async () => {
    try {
      if (await offscreen.hasDocument()) return;
      await offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [offscreen.Reason.BLOBS],
        justification: 'Assemble HLS video segments and fetch images into Blob for CRC32 hashing',
      });
    } finally {
      creatingOffscreenPromise = null;
    }
  })();

  await creatingOffscreenPromise;
}

// DeclarativeNetRequest session rule helper to inject Referer & Origin for hotlink-protected CDNs
async function injectHeadersForDomain(
  targetUrl: string,
  headers: Record<string, string>
): Promise<number | undefined> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return undefined;

  try {
    const parsed = new URL(targetUrl);
    const domain = parsed.hostname;
    if (!domain) return undefined;

    const modifyHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];

    if (headers['Referer']) {
      modifyHeaders.push({
        header: 'Referer',
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: headers['Referer'],
      });
    }
    if (headers['Origin']) {
      modifyHeaders.push({
        header: 'Origin',
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: headers['Origin'],
      });
    }
    if (headers['User-Agent']) {
      modifyHeaders.push({
        header: 'User-Agent',
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: headers['User-Agent'],
      });
    }

    if (modifyHeaders.length === 0) return undefined;

    const ruleId = dnrRuleCounter++;
    const rule: chrome.declarativeNetRequest.Rule = {
      id: ruleId,
      priority: 1,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        requestHeaders: modifyHeaders,
      },
      condition: {
        urlFilter: `||${domain}`,
        resourceTypes: [
          chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
          chrome.declarativeNetRequest.ResourceType.OTHER,
          chrome.declarativeNetRequest.ResourceType.MEDIA,
        ],
      },
    };

    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [rule],
    });

    return ruleId;
  } catch (err) {
    console.warn('Failed to register DNR session rule:', err);
    return undefined;
  }
}

async function removeDnrSessionRule(ruleId?: number): Promise<void> {
  if (!ruleId || !chrome.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
    });
  } catch {}
}

// 1. Capture request headers (Referer, Origin, User-Agent)
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !details.requestHeaders) return;

    const captured: Record<string, string> = {};
    for (const h of details.requestHeaders) {
      const lower = h.name.toLowerCase();
      if (lower === 'referer' && h.value) captured['Referer'] = h.value;
      if (lower === 'origin' && h.value) captured['Origin'] = h.value;
      if (lower === 'user-agent' && h.value) captured['User-Agent'] = h.value;
    }

    if (Object.keys(captured).length > 0) {
      requestHeadersMap.set(details.url, { headers: captured, time: Date.now() });
      if (requestHeadersMap.size > 200) {
        cleanupOldHeaders();
      }
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

function getHeaderValue(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === lower) {
      return h.value;
    }
  }
  return undefined;
}

function parseTotalSize(
  headers: chrome.webRequest.HttpHeader[] | undefined
): number | undefined {
  const contentRange = getHeaderValue(headers, 'content-range');
  if (contentRange) {
    const match = /\/(\d+)$/.exec(contentRange.trim());
    if (match) {
      const total = parseInt(match[1], 10);
      if (!Number.isNaN(total) && total > 0) return total;
    }
  }
  const contentLength = getHeaderValue(headers, 'content-length');
  if (contentLength) {
    const len = parseInt(contentLength.trim(), 10);
    if (!Number.isNaN(len) && len > 0) return len;
  }
  return undefined;
}

function classifyMediaType(url: string, contentType: string): MediaType | null {
  const ct = contentType.toLowerCase().split(';')[0].trim();

  if (
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'application/x-mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl' ||
    /\.m3u8(\?|$|#)/i.test(url)
  ) {
    return 'm3u8';
  }

  if (ct === 'video/mp4' || /\.mp4(\?|$|#)/i.test(url)) {
    return 'mp4';
  }

  if (ct === 'video/webm' || /\.webm(\?|$|#)/i.test(url)) {
    return 'webm';
  }

  if (ct === 'video/x-matroska' || /\.mkv(\?|$|#)/i.test(url)) {
    return 'mkv';
  }

  if (ct === 'video/quicktime' || /\.mov(\?|$|#)/i.test(url)) {
    return 'mov';
  }

  if (ct.startsWith('video/')) {
    return 'other';
  }

  return null;
}

const ACTIVE_DOWNLOADS_KEY = 'activeDownloads';

async function getActiveDownloadsRegistry(): Promise<Record<string, ActiveDownloadItem>> {
  try {
    const data = await chrome.storage.session.get(ACTIVE_DOWNLOADS_KEY);
    return (data[ACTIVE_DOWNLOADS_KEY] as Record<string, ActiveDownloadItem>) || {};
  } catch {
    return {};
  }
}

async function saveActiveDownloadsRegistry(registry: Record<string, ActiveDownloadItem>): Promise<void> {
  try {
    await chrome.storage.session.set({ [ACTIVE_DOWNLOADS_KEY]: registry });
  } catch {}
  await refreshToolbarBadge();
  chrome.runtime.sendMessage({
    type: 'ACTIVE_DOWNLOADS_UPDATED',
    downloads: Object.values(registry),
  } as ExtMessage).catch(() => {});
}

async function updateActiveDownload(jobId: string, partial: Partial<ActiveDownloadItem>): Promise<void> {
  const registry = await getActiveDownloadsRegistry();
  const existing = registry[jobId] || {
    jobId,
    tabId: -1,
    filename: 'video',
    percent: 0,
    status: 'downloading',
    startedAt: Date.now(),
  };
  registry[jobId] = { ...existing, ...partial };
  await saveActiveDownloadsRegistry(registry);
}

// Progress throttling to avoid session storage thrashing
const progressThrottleMap = new Map<string, { lastTime: number; lastPercent: number }>();

async function updateActiveDownloadProgress(jobId: string, percent: number): Promise<void> {
  const now = Date.now();
  const state = progressThrottleMap.get(jobId);
  if (state && now - state.lastTime < 250 && Math.abs(percent - state.lastPercent) < 3 && percent < 100) {
    return;
  }
  progressThrottleMap.set(jobId, { lastTime: now, lastPercent: percent });
  await updateActiveDownload(jobId, { percent });
}

async function clearFinishedDownloads(targetJobId?: string): Promise<void> {
  const registry = await getActiveDownloadsRegistry();
  if (targetJobId) {
    delete registry[targetJobId];
  } else {
    for (const [id, item] of Object.entries(registry)) {
      if (item.status === 'completed' || item.status === 'canceled' || item.status === 'error') {
        delete registry[id];
      }
    }
  }
  await saveActiveDownloadsRegistry(registry);
}

/**
 * Global Badge Priority Rule:
 * If ANY download is active (status === 'downloading'), override the badge globally
 * to show "↓<count>" in green (#16a34a).
 * When active downloads return to 0, restore the tab-specific detected video count in indigo (#6366f1).
 */
async function refreshToolbarBadge(activeTabId?: number): Promise<void> {
  try {
    const registry = await getActiveDownloadsRegistry();
    const downloadingCount = Object.values(registry).filter((d) => d.status === 'downloading').length;

    if (downloadingCount > 0) {
      const badgeText = `\u2193${downloadingCount}`;
      await chrome.action.setBadgeText({ text: badgeText });
      await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });

      // Apply to all open tabs so tab-specific badge overrides don't hide the download indicator
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) {
        if (t.id) {
          await chrome.action.setBadgeText({ tabId: t.id, text: badgeText }).catch(() => {});
          await chrome.action.setBadgeBackgroundColor({ tabId: t.id, color: '#16a34a' }).catch(() => {});
        }
      }
      return;
    }

    // No active downloads: clear global badge and restore tab-specific detected video counts
    await chrome.action.setBadgeText({ text: '' });

    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id) {
        const sessionKey = `tab_${t.id}`;
        const data = await chrome.storage.session.get(sessionKey);
        const items: DetectedMedia[] = Array.isArray(data[sessionKey]) ? data[sessionKey] : [];
        const count = items.length;

        await chrome.action.setBadgeText({
          tabId: t.id,
          text: count > 0 ? String(count) : '',
        }).catch(() => {});
        if (count > 0) {
          await chrome.action.setBadgeBackgroundColor({
            tabId: t.id,
            color: '#6366f1',
          }).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.debug('Failed to refresh toolbar badge:', err);
  }
}

async function processResponseHeaders(
  details: chrome.webRequest.WebResponseHeadersDetails
): Promise<void> {
  if (details.tabId < 0) return;

  // Ignore TS / M4S media segments
  if (/\.(ts|m4s)(\?|$|#)/i.test(details.url)) {
    return;
  }

  // Only accept successful responses (200 OK or 206 Partial Content)
  if (details.statusCode < 200 || details.statusCode >= 300) {
    return;
  }

  const contentType = getHeaderValue(details.responseHeaders, 'content-type') || '';
  const mediaType = classifyMediaType(details.url, contentType);
  if (!mediaType) return;

  const size = parseTotalSize(details.responseHeaders);

  // Ignore progressive media files with Content-Length < 500,000 bytes
  if (mediaType !== 'm3u8' && size !== undefined && size < 500_000) {
    return;
  }

  const cached = requestHeadersMap.get(details.url);
  const headers = cached ? { ...cached.headers } : {};

  const tabId = details.tabId;
  const frameId = details.frameId;
  const sessionKey = `tab_${tabId}`;

  try {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const data = await chrome.storage.session.get(sessionKey);
    const items: DetectedMedia[] = Array.isArray(data[sessionKey]) ? data[sessionKey] : [];

    const isFirstM3u8 = mediaType === 'm3u8' && items.every((i) => i.type !== 'm3u8' || i.frameId !== frameId);
    const { filename, label, subtitle, isMaster } = buildMediaLabelAndFilename(
      details.url,
      mediaType,
      tab?.title,
      isFirstM3u8,
      contentType
    );

    let newItem: DetectedMedia;
    const existingIndex = items.findIndex((i) => i.url === details.url && i.frameId === frameId);
    if (existingIndex >= 0) {
      if (size && (!items[existingIndex].size || size > items[existingIndex].size!)) {
        items[existingIndex].size = size;
      }
      items[existingIndex].headers = {
        ...items[existingIndex].headers,
        ...headers,
      };
      newItem = items[existingIndex];
    } else {
      newItem = {
        url: details.url,
        type: mediaType,
        contentType: contentType.split(';')[0].trim(),
        size,
        tabId,
        frameId,
        headers,
        timestamp: Date.now(),
        filename,
        label,
        subtitle,
        isMaster,
      };
      items.push(newItem);
    }

    await chrome.storage.session.set({ [sessionKey]: items });
    await refreshToolbarBadge(tabId);

    // Frame-Scoped Push: Send strictly to this specific frameId
    const msg: ExtMessage = {
      type: 'MEDIA_DETECTED',
      media: newItem,
      allMedia: items.filter((i) => i.frameId === details.frameId),
    };

    chrome.tabs.sendMessage(tabId, msg, { frameId: details.frameId }).catch(() => {});

    // Asynchronously inspect master playlist for resolution variants and DRM markers
    if (mediaType === 'm3u8' && !newItem.isDrm && !newItem.variants && !inspectedPlaylists.has(details.url)) {
      inspectedPlaylists.add(details.url);
      void inspectMasterPlaylist(tabId, frameId, details.url, tab?.title, headers);
    }
  } catch (err) {
    console.error('Failed to store detected media in session:', err);
  }
}

async function inspectMasterPlaylist(
  tabId: number,
  frameId: number,
  url: string,
  pageTitle?: string,
  headers: Record<string, string> = {}
): Promise<void> {
  let ruleId: number | undefined;
  try {
    if (headers['Referer'] || headers['Origin']) {
      ruleId = await injectHeadersForDomain(url, headers);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        ...(headers['User-Agent'] ? { 'User-Agent': headers['User-Agent'] } : {}),
      },
      credentials: 'include',
    });
    clearTimeout(timeout);

    if (!res.ok) return;
    const text = await res.text();

    const drm = detectDrmMarkers(text);
    const hasVariants = text.includes('#EXT-X-STREAM-INF');

    if (!drm && !hasVariants) {
      return;
    }

    const sessionKey = `tab_${tabId}`;
    const data = await chrome.storage.session.get(sessionKey);
    const items: DetectedMedia[] = Array.isArray(data[sessionKey]) ? data[sessionKey] : [];
    const itemIndex = items.findIndex((i) => i.url === url && i.frameId === frameId);
    if (itemIndex === -1) return;

    const item = items[itemIndex];
    if (drm) {
      item.isDrm = true;
      item.drmReason = drm;
      item.label = 'DRM Protected';
    }

    if (hasVariants) {
      const variants = parseMasterPlaylistVariants(text, url, pageTitle);
      if (variants.length > 0) {
        item.isMaster = true;
        item.variants = variants;
      }
    }

    items[itemIndex] = item;
    await chrome.storage.session.set({ [sessionKey]: items });

    // Push updated stream info to the frame
    const msg: ExtMessage = {
      type: 'MEDIA_DETECTED',
      media: item,
      allMedia: items.filter((i) => i.frameId === frameId),
    };
    chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => {});
  } catch (err) {
    console.debug('Master playlist inspection completed or skipped:', err);
  } finally {
    if (ruleId) {
      void removeDnrSessionRule(ruleId);
    }
  }
}

// 2. Sniff media streams in onHeadersReceived
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    void processResponseHeaders(details);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders']
);

// 3. Clear session storage when a tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  void chrome.storage.session.remove(`tab_${tabId}`);
  for (const [id, job] of activeHlsJobs.entries()) {
    if (job.tabId === tabId) {
      void removeDnrSessionRule(job.ruleId);
      activeHlsJobs.delete(id);
    }
  }
  void refreshToolbarBadge();
});

// 4. Clear session storage on top-level navigation reload
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    void chrome.storage.session.remove(`tab_${tabId}`);
    void refreshToolbarBadge(tabId);
  }
});

// 5. Update badge when active tab changes
chrome.tabs.onActivated.addListener((activeInfo) => {
  void refreshToolbarBadge(activeInfo.tabId);
});

// 6. Clean up Blob URLs when chrome downloads complete or fail
chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
    const blobUrl = downloadBlobMap.get(delta.id);
    if (blobUrl) {
      downloadBlobMap.delete(delta.id);
      chrome.runtime.sendMessage({
        type: 'REVOKE_BLOB_URL',
        blobUrl,
      } as ExtMessage).catch(() => {});
    }
  }
});

function mimeToExtension(mimeType?: string): string | undefined {
  if (!mimeType) return undefined;
  const lower = mimeType.toLowerCase().split(';')[0].trim();
  switch (lower) {
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/avif':
      return '.avif';
    case 'image/gif':
      return '.gif';
    case 'image/bmp':
      return '.bmp';
    case 'image/svg+xml':
      return '.svg';
    case 'image/tiff':
      return '.tiff';
    default:
      return undefined;
  }
}

function extractImageExtension(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.(jpg|jpeg|png|webp|avif|gif|bmp|tiff|svg)$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      return ext === 'jpeg' ? '.jpg' : `.${ext}`;
    }
  } catch {}
  return '.jpg';
}

function buildImageFilename(
  url: string,
  providedName?: string,
  crc32?: string,
  mimeType?: string,
  altText?: string
): string {
  const mimeExt = mimeToExtension(mimeType);
  const urlExt = extractImageExtension(url);
  const ext = mimeExt || urlExt || '.jpg';

  let baseName = '';
  if (providedName && providedName.trim().length > 0) {
    baseName = providedName.trim().replace(/\.(jpg|jpeg|png|webp|avif|gif|bmp|tiff|svg)$/i, '');
  } else if (altText && altText.trim().length > 1) {
    baseName = altText.trim().replace(/\.(jpg|jpeg|png|webp|avif|gif|bmp|tiff|svg)$/i, '');
  } else {
    try {
      const pathname = new URL(url).pathname;
      const basename = pathname.split('/').filter(Boolean).pop() || '';
      baseName = basename.replace(/\.(jpg|jpeg|png|webp|avif|gif|bmp|tiff|svg)$/i, '');
    } catch {}
  }
  if (!baseName) {
    baseName = `image_${Date.now()}`;
  }

  const cleanBase =
    baseName
      .replace(/\s*\[[0-9A-Fa-f]{8}\]/g, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'image';

  return crc32 ? `${cleanBase} [${crc32.toUpperCase()}]${ext}` : `${cleanBase}${ext}`;
}

async function processAndDownloadImage(
  img: { url: string; filename?: string; referer?: string }
): Promise<{ downloadId: number; crc32?: string }> {
  const jobId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const headers = getHeadersForUrl(img.url);
  if (img.referer && !headers['Referer']) {
    headers['Referer'] = img.referer;
  }

  let ruleId: number | undefined;
  if (headers['Referer'] || headers['Origin']) {
    ruleId = await injectHeadersForDomain(img.url, headers);
  }

  const initialFilename = buildImageFilename(img.url, img.filename);

  await updateActiveDownload(jobId, {
    jobId,
    tabId: -1,
    url: img.url,
    filename: initialFilename,
    percent: 0,
    status: 'downloading',
    startedAt: Date.now(),
  });

  try {
    let blobUrl: string | undefined;
    let crc32: string | undefined;
    let mimeType: string | undefined;

    try {
      await ensureOffscreenDocument();
      const res = (await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_IMAGE_WITH_CRC',
        url: img.url,
        headers,
      } as ExtMessage)) as OffscreenImageResponse;

      if (res?.ok && res.blobUrl && res.crc32) {
        blobUrl = res.blobUrl;
        crc32 = res.crc32.toUpperCase();
        mimeType = res.mimeType;
      }
    } catch (offscreenErr) {
      console.warn('Offscreen image fetch error, falling back to direct download:', offscreenErr);
    }

    if (blobUrl && crc32) {
      const safeFilename = buildImageFilename(img.url, img.filename, crc32, mimeType);
      try {
        const downloadId = await chrome.downloads.download({
          url: blobUrl,
          filename: safeFilename,
          saveAs: false,
        });

        downloadBlobMap.set(downloadId, blobUrl);

        await updateActiveDownload(jobId, {
          status: 'completed',
          percent: 100,
          filename: safeFilename,
          crc32,
          completedAt: Date.now(),
        });

        return { downloadId, crc32 };
      } catch (blobDlErr) {
        chrome.runtime.sendMessage({
          type: 'REVOKE_BLOB_URL',
          blobUrl,
        } as ExtMessage).catch(() => {});
        console.warn('Blob download error, falling back to direct download:', blobDlErr);
      }
    }

    // Safe Fallback: direct chrome.downloads.download without CRC32
    const safeFilename = buildImageFilename(img.url, img.filename);
    const downloadId = await chrome.downloads.download({
      url: img.url,
      filename: safeFilename,
      saveAs: false,
    });

    await updateActiveDownload(jobId, {
      status: 'completed',
      percent: 100,
      filename: safeFilename,
      completedAt: Date.now(),
    });

    return { downloadId };
  } catch (err: any) {
    const errorMsg = chrome.runtime.lastError?.message || err?.message || String(err);
    await updateActiveDownload(jobId, {
      status: 'error',
      error: errorMsg,
      completedAt: Date.now(),
    });
    throw err;
  } finally {
    if (ruleId) {
      setTimeout(() => void removeDnrSessionRule(ruleId), 8000);
    }
  }
}

// 7. Message handler for content.ts, popup.ts, and offscreen.ts
chrome.runtime.onMessage.addListener(
  (message: ExtMessage, sender, sendResponse: (res: any) => void) => {
    if (message.type === 'DOWNLOAD_IMAGE') {
      const { url, filename, referer } = message;

      if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        sendResponse({ ok: false, error: 'Invalid image URL (must be http:// or https://)' });
        return false;
      }

      (async () => {
        try {
          const res = await processAndDownloadImage({ url, filename, referer });
          sendResponse({ ok: true, downloadId: res.downloadId, crc32: res.crc32 });
        } catch (err: any) {
          const errorMsg = chrome.runtime.lastError?.message || err?.message || String(err);
          console.error('Failed to download image:', errorMsg);
          sendResponse({ ok: false, error: errorMsg });
        }
      })();

      return true;
    }

    if (message.type === 'DOWNLOAD_IMAGES') {
      const { images } = message;
      (async () => {
        const validImages = images.filter(
          (img) => img.url && (img.url.startsWith('http://') || img.url.startsWith('https://'))
        );
        let successCount = 0;
        let lastErrorMsg: string | undefined;
        let index = 0;

        const concurrency = Math.min(4, Math.max(1, validImages.length));
        const worker = async () => {
          while (index < validImages.length) {
            const currentImg = validImages[index++];
            try {
              await processAndDownloadImage(currentImg);
              successCount++;
            } catch (err: any) {
              lastErrorMsg = err?.message || String(err);
              console.error('Batch image download failed for', currentImg.url, lastErrorMsg);
            }
          }
        };

        const workers = Array.from({ length: concurrency }, () => worker());
        await Promise.all(workers);

        sendResponse({ ok: successCount > 0, count: successCount, error: lastErrorMsg });
      })();

      return true;
    }
    if (message.type === 'GET_TAB_MEDIA') {
      const explicitTabId = message.tabId;
      const targetTabId = explicitTabId ?? sender.tab?.id;

      if (typeof targetTabId !== 'number') {
        sendResponse({ media: [] });
        return false;
      }

      chrome.storage.session
        .get(`tab_${targetTabId}`)
        .then((data) => {
          const items: DetectedMedia[] = Array.isArray(data[`tab_${targetTabId}`])
            ? data[`tab_${targetTabId}`]
            : [];

          // If request came from popup (explicit tabId), return all frames
          if (explicitTabId !== undefined || !sender.tab) {
            sendResponse({ media: items });
          } else {
            // Frame-Scoped Query: return strictly media for this specific frame
            const frameId = sender.frameId ?? 0;
            const frameItems = items.filter((i) => i.frameId === frameId);
            sendResponse({ media: frameItems });
          }
        })
        .catch(() => {
          sendResponse({ media: [] });
        });
      return true;
    }

    if (message.type === 'GET_ACTIVE_DOWNLOADS') {
      getActiveDownloadsRegistry()
        .then((registry) => {
          sendResponse({ downloads: Object.values(registry) });
        })
        .catch(() => {
          sendResponse({ downloads: [] });
        });
      return true;
    }

    if (message.type === 'CLEAR_COMPLETED_DOWNLOADS') {
      clearFinishedDownloads(message.jobId)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.type === 'CANCEL_DOWNLOAD') {
      const targetTabId = message.tabId ?? sender.tab?.id ?? -1;
      const jobId = message.jobId;
      const overlayId = message.overlayId;

      if (jobId) {
        void updateActiveDownload(jobId, {
          status: 'canceled',
          completedAt: Date.now(),
        });
      }

      chrome.runtime.sendMessage({
        type: 'CANCEL_DOWNLOAD',
        jobId,
        overlayId,
        tabId: targetTabId,
      } as ExtMessage).catch(() => {});

      if (jobId && activeHlsJobs.has(jobId)) {
        const job = activeHlsJobs.get(jobId);
        void removeDnrSessionRule(job?.ruleId);
        activeHlsJobs.delete(jobId);
      }

      if (targetTabId >= 0) {
        chrome.tabs.sendMessage(targetTabId, {
          type: 'DOWNLOAD_CANCELED',
          jobId,
          overlayId,
          tabId: targetTabId,
        } as ExtMessage).catch(() => {});
      }

      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'DOWNLOAD_MEDIA') {
      const targetTabId = message.tabId ?? sender.tab?.id ?? -1;
      const jobId = message.jobId || `job_${targetTabId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const overlayId = message.overlayId;

      // Progressive video: .mp4, .webm, .mkv, .mov, other
      if (message.mediaType !== 'm3u8') {
        const exactExt = getFileExtensionFromUrlOrType(message.url, message.mediaType);
        const finalFilename = sanitizeFilename(
          message.filename.replace(/\.(mp4|webm|mkv|mov|ts|flv|avi)$/i, ''),
          exactExt
        );

        void updateActiveDownload(jobId, {
          jobId,
          tabId: targetTabId,
          overlayId,
          url: message.url,
          filename: finalFilename,
          percent: 0,
          status: 'downloading',
          startedAt: Date.now(),
        });

        chrome.downloads
          .download({
            url: message.url,
            filename: finalFilename,
            saveAs: false,
          })
          .then((downloadId) => {
            void updateActiveDownload(jobId, {
              status: 'completed',
              percent: 100,
              completedAt: Date.now(),
            });
            const resp: DownloadResponse = { ok: true, jobId, downloadId };
            sendResponse(resp);
            if (targetTabId >= 0) {
              chrome.tabs.sendMessage(targetTabId, {
                type: 'DOWNLOAD_COMPLETE',
                jobId,
                overlayId,
                tabId: targetTabId,
                url: message.url,
                filename: finalFilename,
              } as ExtMessage).catch(() => {});
            }
          })
          .catch((err) => {
            const errorMsg = err instanceof Error ? err.message : String(err);
            void updateActiveDownload(jobId, {
              status: 'error',
              error: errorMsg,
              completedAt: Date.now(),
            });
            const resp: DownloadResponse = { ok: false, jobId, error: errorMsg };
            sendResponse(resp);
            if (targetTabId >= 0) {
              chrome.tabs.sendMessage(targetTabId, {
                type: 'DOWNLOAD_ERROR',
                jobId,
                overlayId,
                tabId: targetTabId,
                url: message.url,
                error: errorMsg,
              } as ExtMessage).catch(() => {});
            }
          });
        return true;
      }

      // HLS (.m3u8): execute in offscreen document with declarativeNetRequest header injection
      if (message.mediaType === 'm3u8') {
        const cachedHeaders = getHeadersForUrl(message.url);

        void updateActiveDownload(jobId, {
          jobId,
          tabId: targetTabId,
          overlayId,
          url: message.url,
          filename: message.filename,
          percent: 0,
          status: 'downloading',
          startedAt: Date.now(),
        });

        void (async () => {
          let ruleId: number | undefined;
          try {
            ruleId = await injectHeadersForDomain(message.url, cachedHeaders);

            activeHlsJobs.set(jobId, {
              tabId: targetTabId,
              overlayId,
              url: message.url,
              filename: message.filename,
              ruleId,
            });

            await ensureOffscreenDocument();

            const concurrency = activeHlsJobs.size > 1 ? 4 : 6;

            chrome.runtime.sendMessage({
              type: 'START_OFFSCREEN_HLS_DOWNLOAD',
              jobId,
              overlayId,
              tabId: targetTabId,
              url: message.url,
              filename: message.filename,
              headers: cachedHeaders,
              concurrency,
            } as ExtMessage).catch(() => {});
          } catch (err: any) {
            if (ruleId) {
              void removeDnrSessionRule(ruleId);
            }
            void updateActiveDownload(jobId, {
              status: 'error',
              error: err?.message || 'Failed to initialize offscreen downloader',
              completedAt: Date.now(),
            });
            if (targetTabId >= 0) {
              chrome.tabs.sendMessage(targetTabId, {
                type: 'DOWNLOAD_ERROR',
                jobId,
                overlayId,
                tabId: targetTabId,
                url: message.url,
                error: err?.message || 'Failed to initialize offscreen downloader',
              } as ExtMessage).catch(() => {});
            }
          }
        })();

        sendResponse({ ok: true, jobId });
        return false;
      }

      return false;
    }

    // Relay DOWNLOAD_PROGRESS from offscreen document to originating tab & popup
    if (message.type === 'DOWNLOAD_PROGRESS') {
      void updateActiveDownloadProgress(message.jobId, message.percent);
      if (message.tabId >= 0) {
        chrome.tabs.sendMessage(message.tabId, message).catch(() => {});
      }
      return false;
    }

    // Offscreen assembly complete: trigger download of Blob URL & clean up DNR rule
    if (message.type === 'OFFSCREEN_DOWNLOAD_COMPLETE') {
      const { jobId, overlayId, tabId, url, blobUrl, filename, crc32 } = message;
      const job = activeHlsJobs.get(jobId);
      if (job) {
        job.blobUrl = blobUrl;
        void removeDnrSessionRule(job.ruleId);
        activeHlsJobs.delete(jobId);
      }

      const normalizedCrc32 = crc32 ? crc32.toUpperCase() : undefined;
      const ext = (filename.endsWith('.ts') || job?.filename.endsWith('.ts')) ? '.ts' : '.mp4';
      const rawName = filename || job?.filename || 'video';
      const cleanTitle = rawName
        .replace(/\s*\[[0-9A-Fa-f]{8}\]/g, '')
        .replace(/\.(mp4|ts|m3u8|m4s|webm|mkv|mov)$/i, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      const safeFilename = normalizedCrc32
        ? `${cleanTitle || 'video'} [${normalizedCrc32}]${ext}`
        : `${cleanTitle || 'video'}${ext}`;

      void updateActiveDownload(jobId, {
        status: 'completed',
        percent: 100,
        filename: safeFilename,
        crc32: normalizedCrc32,
        completedAt: Date.now(),
      });

      chrome.downloads
        .download({
          url: blobUrl,
          filename: safeFilename,
          saveAs: false,
        })
        .then((downloadId) => {
          downloadBlobMap.set(downloadId, blobUrl);
          if (tabId >= 0) {
            chrome.tabs.sendMessage(tabId, {
              type: 'DOWNLOAD_COMPLETE',
              jobId,
              overlayId,
              tabId,
              url,
              filename: safeFilename,
              crc32: normalizedCrc32,
            } as ExtMessage).catch(() => {});
          }
        })
        .catch((err) => {
          chrome.runtime.sendMessage({
            type: 'REVOKE_BLOB_URL',
            blobUrl,
          } as ExtMessage).catch(() => {});

          const errorMsg = err instanceof Error ? err.message : String(err);
          void updateActiveDownload(jobId, {
            status: 'error',
            error: errorMsg,
            completedAt: Date.now(),
          });

          if (tabId >= 0) {
            chrome.tabs.sendMessage(tabId, {
              type: 'DOWNLOAD_ERROR',
              jobId,
              overlayId,
              tabId,
              url,
              error: errorMsg,
            } as ExtMessage).catch(() => {});
          }
        });
      return false;
    }

    // Offscreen assembly error / cancellation
    if (message.type === 'OFFSCREEN_DOWNLOAD_ERROR') {
      const { jobId, overlayId, tabId, url, error, isCancelled } = message;
      if (jobId && activeHlsJobs.has(jobId)) {
        const job = activeHlsJobs.get(jobId);
        void removeDnrSessionRule(job?.ruleId);
        activeHlsJobs.delete(jobId);
      }

      if (jobId) {
        void updateActiveDownload(jobId, {
          status: isCancelled ? 'canceled' : 'error',
          error: isCancelled ? undefined : error,
          completedAt: Date.now(),
        });
      }

      if (tabId >= 0) {
        if (isCancelled) {
          chrome.tabs.sendMessage(tabId, {
            type: 'DOWNLOAD_CANCELED',
            jobId,
            overlayId,
            tabId,
            url,
          } as ExtMessage).catch(() => {});
        } else {
          chrome.tabs.sendMessage(tabId, {
            type: 'DOWNLOAD_ERROR',
            jobId,
            overlayId,
            tabId,
            url,
            error,
          } as ExtMessage).catch(() => {});
        }
      }
      return false;
    }

    // Forward DOWNLOAD_CANCELED
    if (message.type === 'DOWNLOAD_CANCELED') {
      if (message.tabId >= 0) {
        chrome.tabs.sendMessage(message.tabId, message).catch(() => {});
      }
      return false;
    }

    return false;
  }
);
