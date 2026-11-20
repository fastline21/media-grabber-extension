import { downloadHls } from './hls-downloader';
import { computePartsCrc32 } from './crc32';
import { ExtMessage, OffscreenImageResponse } from './types';

// Map of active Blob URLs so they can be revoked on completion/error
const activeBlobUrls = new Set<string>();

// Deterministic map of active job controllers for cancellation (jobId -> AbortController)
const activeControllers = new Map<string, AbortController>();

chrome.runtime.onMessage.addListener((message: ExtMessage, _sender, sendResponse: (res: any) => void) => {
  if (message.type === 'DOWNLOAD_IMAGE_WITH_CRC') {
    const { url, headers } = message;
    void (async () => {
      try {
        const fetchHeaders: Record<string, string> = {};
        if (headers) {
          Object.assign(fetchHeaders, headers);
        }
        const res = await fetch(url, {
          headers: fetchHeaders,
          credentials: 'include',
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const mimeType = res.headers.get('content-type')?.split(';')[0].trim() || 'image/jpeg';
        const buf = await res.arrayBuffer();
        const crc32Hex = computePartsCrc32([buf]);
        const blob = new Blob([buf], { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);
        activeBlobUrls.add(blobUrl);
        sendResponse({ ok: true, blobUrl, crc32: crc32Hex, mimeType } as OffscreenImageResponse);
      } catch (err: any) {
        sendResponse({ ok: false, error: err?.message || String(err) } as OffscreenImageResponse);
      }
    })();
    return true;
  }

  if (message.type === 'START_OFFSCREEN_HLS_DOWNLOAD') {
    const { jobId, overlayId, tabId, url, filename } = message;

    const controller = new AbortController();
    activeControllers.set(jobId, controller);

    // Concurrency Guardrail: cap per-job segment workers at 4 when multiple jobs run simultaneously
    const concurrency = activeControllers.size > 1 ? 4 : (message.concurrency || 6);

    void (async () => {
      try {
        const { blob, filename: finalFilename, crc32 } = await downloadHls({
          playlistUrl: url,
          filename,
          concurrency,
          signal: controller.signal,
          onProgress: (progress) => {
            if (controller.signal.aborted) return;
            chrome.runtime
              .sendMessage({
                type: 'DOWNLOAD_PROGRESS',
                jobId,
                overlayId,
                tabId,
                url,
                percent: progress.percent,
                downloadedSegments: progress.downloadedSegments,
                totalSegments: progress.totalSegments,
              } as ExtMessage)
              .catch(() => {});
          },
        });

        activeControllers.delete(jobId);

        if (controller.signal.aborted) {
          return;
        }

        const blobUrl = URL.createObjectURL(blob);
        activeBlobUrls.add(blobUrl);

        chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
            jobId,
            overlayId,
            tabId,
            url,
            blobUrl,
            filename: finalFilename,
            crc32,
          } as ExtMessage)
          .catch(() => {});
      } catch (err: any) {
        activeControllers.delete(jobId);

        const isCancelled = err?.name === 'AbortError' || controller.signal.aborted;
        chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_DOWNLOAD_ERROR',
            jobId,
            overlayId,
            tabId,
            url,
            error: isCancelled ? 'Download cancelled' : (err?.message || 'Download failed'),
            isCancelled,
          } as ExtMessage)
          .catch(() => {});
      }
    })();
    return false;
  }

  if (message.type === 'CANCEL_DOWNLOAD') {
    const { jobId, overlayId, tabId } = message;
    if (jobId && activeControllers.has(jobId)) {
      activeControllers.get(jobId)?.abort();
      activeControllers.delete(jobId);
    }

    if (tabId !== undefined && tabId >= 0) {
      chrome.runtime
        .sendMessage({
          type: 'DOWNLOAD_CANCELED',
          jobId,
          overlayId,
          tabId,
        } as ExtMessage)
        .catch(() => {});
    }
    return false;
  }

  if (message.type === 'REVOKE_BLOB_URL') {
    if (activeBlobUrls.has(message.blobUrl)) {
      URL.revokeObjectURL(message.blobUrl);
      activeBlobUrls.delete(message.blobUrl);
    }
    return false;
  }

  return false;
});
