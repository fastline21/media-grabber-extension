import {
  ActiveDownloadItem,
  DetectedMedia,
  DownloadResponse,
  ExtMessage,
  ScannedImage,
  formatBytes,
} from './types';

const warningBanner = document.getElementById('incognitoWarning') as HTMLElement;
const mediaList = document.getElementById('mediaList') as HTMLElement;
const countBadge = document.getElementById('countBadge') as HTMLElement;

const downloadsContainer = document.getElementById('downloadsContainer') as HTMLElement;
const downloadsTitle = document.getElementById('downloadsTitle') as HTMLElement;
const clearCompletedBtn = document.getElementById('clearCompletedBtn') as HTMLButtonElement;
const downloadsList = document.getElementById('downloadsList') as HTMLElement;

const tabVideosBtn = document.getElementById('tabVideosBtn') as HTMLButtonElement;
const tabImagesBtn = document.getElementById('tabImagesBtn') as HTMLButtonElement;
const videosTabContent = document.getElementById('videosTabContent') as HTMLElement;
const imagesTabContent = document.getElementById('imagesTabContent') as HTMLElement;
const imageSizeFilter = document.getElementById('imageSizeFilter') as HTMLSelectElement;
const downloadAllImagesBtn = document.getElementById('downloadAllImagesBtn') as HTMLButtonElement;
const imagesGrid = document.getElementById('imagesGrid') as HTMLElement;

let currentTabId: number | null = null;
let currentTabUrl: string | undefined;
let activeDownloads: ActiveDownloadItem[] = [];
let currentTab: 'videos' | 'images' = 'videos';
let detectedVideosCount = 0;
let scannedImages: ScannedImage[] = [];
let hasScannedImages = false;

// 1. Verify Brave Private / Incognito permission
chrome.extension.isAllowedIncognitoAccess((isAllowed) => {
  if (!isAllowed && warningBanner) {
    warningBanner.style.display = 'block';
  }
});

function renderOngoingDownloads(downloads: ActiveDownloadItem[]): void {
  if (!downloadsContainer || !downloadsList) return;

  if (downloads.length === 0) {
    downloadsContainer.style.display = 'none';
    downloadsList.textContent = '';
    return;
  }

  downloadsContainer.style.display = 'flex';
  downloadsList.textContent = '';

  const activeCount = downloads.filter((d) => d.status === 'downloading').length;
  downloadsTitle.textContent = activeCount > 0 ? `Ongoing Downloads (${activeCount})` : `Downloads (${downloads.length})`;

  const hasFinished = downloads.some((d) => d.status !== 'downloading');
  if (clearCompletedBtn) {
    clearCompletedBtn.style.display = hasFinished ? 'inline-block' : 'none';
  }

  // Sort: downloading first (by startedAt desc), then others (by completedAt desc)
  const sorted = [...downloads].sort((a, b) => {
    if (a.status === 'downloading' && b.status !== 'downloading') return -1;
    if (a.status !== 'downloading' && b.status === 'downloading') return 1;
    if (a.status === 'downloading' && b.status === 'downloading') {
      return (b.startedAt || 0) - (a.startedAt || 0);
    }
    return (b.completedAt || 0) - (a.completedAt || 0);
  });

  for (const dl of sorted) {
    const itemEl = document.createElement('div');
    itemEl.className = 'dl-item';

    if (dl.status === 'downloading') {
      // Ongoing active download row
      const top = document.createElement('div');
      top.className = 'dl-item-top';

      const name = document.createElement('span');
      name.className = 'dl-name';
      name.textContent = dl.filename;
      name.title = dl.filename;

      const pct = document.createElement('span');
      pct.className = 'dl-percent';
      pct.setAttribute('data-progress-pct', dl.jobId);
      pct.textContent = `${dl.percent}%`;

      top.appendChild(name);
      top.appendChild(pct);

      const progressBg = document.createElement('div');
      progressBg.className = 'dl-progress-bg';

      const progressBar = document.createElement('div');
      progressBar.className = 'dl-progress-bar';
      progressBar.setAttribute('data-progress-bar', dl.jobId);
      progressBar.style.width = `${Math.min(99, Math.max(1, dl.percent))}%`;
      progressBg.appendChild(progressBar);

      const actions = document.createElement('div');
      actions.className = 'dl-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn-dl-cancel';
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Cancel';

      cancelBtn.addEventListener('click', () => {
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Cancelling...';
        chrome.runtime.sendMessage({
          type: 'CANCEL_DOWNLOAD',
          jobId: dl.jobId,
          tabId: dl.tabId,
        } as ExtMessage);
      });

      actions.appendChild(cancelBtn);

      itemEl.appendChild(top);
      itemEl.appendChild(progressBg);
      itemEl.appendChild(actions);
    } else {
      // Finished (completed, canceled, error) row
      const row = document.createElement('div');
      row.className = 'dl-completed-row';

      const name = document.createElement('span');
      name.className = 'dl-name';
      name.textContent = dl.filename;
      name.title = dl.filename;

      const badgeGroup = document.createElement('div');
      badgeGroup.className = 'dl-badges-group';

      if (dl.status === 'completed') {
        const doneBadge = document.createElement('span');
        doneBadge.className = 'dl-badge-done';
        doneBadge.textContent = '✓ Done';
        badgeGroup.appendChild(doneBadge);

        if (dl.crc32) {
          const crcBadge = document.createElement('span');
          crcBadge.className = 'dl-crc32-badge';
          crcBadge.textContent = `CRC32: ${dl.crc32}`;
          crcBadge.title = 'Click to copy CRC32 hash';

          crcBadge.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(dl.crc32!);
              crcBadge.textContent = 'Copied!';
              crcBadge.classList.add('copied');
              setTimeout(() => {
                crcBadge.textContent = `CRC32: ${dl.crc32}`;
                crcBadge.classList.remove('copied');
              }, 1600);
            } catch {}
          });

          badgeGroup.appendChild(crcBadge);
        } else {
          const directBadge = document.createElement('span');
          directBadge.className = 'dl-badge-direct';
          directBadge.textContent = 'Direct';
          directBadge.title = 'Direct progressive download';
          badgeGroup.appendChild(directBadge);
        }
      } else if (dl.status === 'canceled') {
        const cancelBadge = document.createElement('span');
        cancelBadge.className = 'dl-badge-canceled';
        cancelBadge.textContent = '✕ Canceled';
        badgeGroup.appendChild(cancelBadge);
      } else if (dl.status === 'error') {
        const errBadge = document.createElement('span');
        errBadge.className = 'dl-badge-error';
        errBadge.textContent = '⚠ Error';
        errBadge.title = dl.error || 'Download failed';
        badgeGroup.appendChild(errBadge);
      }

      const dismissBtn = document.createElement('button');
      dismissBtn.className = 'btn-item-dismiss';
      dismissBtn.type = 'button';
      dismissBtn.textContent = '×';
      dismissBtn.title = 'Dismiss';

      dismissBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({
          type: 'CLEAR_COMPLETED_DOWNLOADS',
          jobId: dl.jobId,
        } as ExtMessage);
      });

      badgeGroup.appendChild(dismissBtn);

      row.appendChild(name);
      row.appendChild(badgeGroup);
      itemEl.appendChild(row);
    }

    downloadsList.appendChild(itemEl);
  }
}

if (clearCompletedBtn) {
  clearCompletedBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      type: 'CLEAR_COMPLETED_DOWNLOADS',
    } as ExtMessage);
  });
}

// Listen for active downloads updates and live progress
chrome.runtime.onMessage.addListener((msg: ExtMessage) => {
  if (msg.type === 'ACTIVE_DOWNLOADS_UPDATED') {
    activeDownloads = msg.downloads;
    renderOngoingDownloads(activeDownloads);
  } else if (msg.type === 'DOWNLOAD_PROGRESS') {
    const item = activeDownloads.find((d) => d.jobId === msg.jobId);
    if (item) {
      item.percent = msg.percent;
      const bar = downloadsList?.querySelector(`[data-progress-bar="${msg.jobId}"]`) as HTMLElement;
      const pct = downloadsList?.querySelector(`[data-progress-pct="${msg.jobId}"]`) as HTMLElement;
      if (bar) bar.style.width = `${Math.min(99, Math.max(1, msg.percent))}%`;
      if (pct) pct.textContent = `${msg.percent}%`;
    }
  }
});

// Tab Switching: Videos vs Images
if (tabVideosBtn && tabImagesBtn) {
  tabVideosBtn.addEventListener('click', () => {
    currentTab = 'videos';
    tabVideosBtn.classList.add('active');
    tabImagesBtn.classList.remove('active');
    if (videosTabContent) videosTabContent.style.display = 'flex';
    if (imagesTabContent) imagesTabContent.style.display = 'none';
    countBadge.textContent = `${detectedVideosCount} video${detectedVideosCount === 1 ? '' : 's'}`;
  });

  tabImagesBtn.addEventListener('click', () => {
    currentTab = 'images';
    tabImagesBtn.classList.add('active');
    tabVideosBtn.classList.remove('active');
    if (imagesTabContent) imagesTabContent.style.display = 'flex';
    if (videosTabContent) videosTabContent.style.display = 'none';

    if (!hasScannedImages) {
      void scanAndRenderImages();
    } else {
      renderFilteredImages();
    }
  });
}

async function scanAndRenderImages(): Promise<void> {
  if (!imagesGrid || !currentTabId) return;

  imagesGrid.innerHTML = '<div class="empty">Scanning page for high-res images...</div>';

  try {
    const res = (await chrome.tabs.sendMessage(
      currentTabId,
      { type: 'SCAN_PAGE_IMAGES' } as ExtMessage,
      { frameId: 0 }
    )) as { images?: ScannedImage[] };

    scannedImages = Array.isArray(res?.images) ? res.images : [];
    hasScannedImages = true;

    if (tabImagesBtn) {
      tabImagesBtn.textContent = `Images (${scannedImages.length})`;
    }

    renderFilteredImages();
  } catch (err) {
    imagesGrid.innerHTML = '<div class="empty">Refresh this page to scan images.</div>';
  }
}

function renderFilteredImages(): void {
  if (!imagesGrid) return;

  const minSize = parseInt(imageSizeFilter?.value || '300', 10);
  const filtered = scannedImages.filter(
    (img) => Math.max(img.width, img.height) >= minSize
  );

  if (currentTab === 'images') {
    countBadge.textContent = `${filtered.length} image${filtered.length === 1 ? '' : 's'}`;
  }

  if (downloadAllImagesBtn) {
    downloadAllImagesBtn.textContent = `Download All (${filtered.length})`;
    downloadAllImagesBtn.disabled = filtered.length === 0;
  }

  if (filtered.length === 0) {
    imagesGrid.innerHTML = `<div class="empty">No images found matching size filter ≥${minSize}px.<br><small style="color:#64748b;margin-top:4px;display:block;">Try selecting "All (≥200px)" above.</small></div>`;
    return;
  }

  imagesGrid.textContent = '';

  for (const img of filtered) {
    const card = document.createElement('div');
    card.className = 'img-card';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'img-thumb-wrap';

    const imageEl = document.createElement('img');
    imageEl.className = 'img-thumb';
    imageEl.src = img.url;
    imageEl.loading = 'lazy';
    imageEl.alt = img.alt || '';

    const resBadge = document.createElement('span');
    resBadge.className = 'img-badge-res';
    resBadge.textContent = `${img.width}×${img.height}`;

    const fmtBadge = document.createElement('span');
    fmtBadge.className = 'img-badge-format';
    fmtBadge.textContent = img.ext;

    thumbWrap.appendChild(imageEl);
    thumbWrap.appendChild(resBadge);
    thumbWrap.appendChild(fmtBadge);

    const footer = document.createElement('div');
    footer.className = 'img-footer';

    const titleEl = document.createElement('span');
    titleEl.className = 'img-title';
    titleEl.textContent = img.alt || img.url.split('/').pop()?.split('?')[0] || 'Image';
    titleEl.title = img.alt ? `${img.alt} (${img.url})` : img.url;

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn-img-dl';
    dlBtn.type = 'button';
    dlBtn.textContent = 'Save';

    dlBtn.addEventListener('click', async () => {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Saving...';

      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'DOWNLOAD_IMAGE',
          url: img.url,
          filename: img.alt,
          referer: currentTabUrl,
        } as ExtMessage)) as { ok: boolean; error?: string };

        if (res?.ok) {
          dlBtn.textContent = '✓ Saved';
          dlBtn.classList.add('done');
          setTimeout(() => {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Save';
            dlBtn.classList.remove('done');
          }, 2000);
        } else {
          dlBtn.textContent = 'Error';
          dlBtn.title = res?.error || 'Download failed';
          setTimeout(() => {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Save';
          }, 2500);
        }
      } catch (err: any) {
        dlBtn.textContent = 'Error';
        dlBtn.title = err?.message || 'Download failed';
        setTimeout(() => {
          dlBtn.disabled = false;
          dlBtn.textContent = 'Save';
        }, 2500);
      }
    });

    footer.appendChild(titleEl);
    footer.appendChild(dlBtn);

    card.appendChild(thumbWrap);
    card.appendChild(footer);
    imagesGrid.appendChild(card);
  }
}

if (imageSizeFilter) {
  imageSizeFilter.addEventListener('change', () => {
    renderFilteredImages();
  });
}

if (downloadAllImagesBtn) {
  downloadAllImagesBtn.addEventListener('click', async () => {
    const minSize = parseInt(imageSizeFilter?.value || '300', 10);
    const filtered = scannedImages.filter(
      (img) => Math.max(img.width, img.height) >= minSize
    );
    if (filtered.length === 0) return;

    downloadAllImagesBtn.disabled = true;
    downloadAllImagesBtn.textContent = `Downloading ${filtered.length}...`;

    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_IMAGES',
        images: filtered.map((img) => ({
          url: img.url,
          filename: img.alt,
          referer: currentTabUrl,
        })),
      } as ExtMessage)) as { ok: boolean; count?: number };

      if (res?.ok) {
        downloadAllImagesBtn.textContent = `✓ Queued ${res.count || filtered.length}!`;
      } else {
        downloadAllImagesBtn.textContent = 'Download error';
      }
    } catch {
      downloadAllImagesBtn.textContent = 'Download error';
    }

    setTimeout(() => {
      downloadAllImagesBtn.disabled = false;
      downloadAllImagesBtn.textContent = `Download All (${filtered.length})`;
    }, 2500);
  });
}

function renderEmpty(text: string): void {
  detectedVideosCount = 0;
  if (tabVideosBtn) tabVideosBtn.textContent = 'Videos (0)';
  mediaList.textContent = '';
  const div = document.createElement('div');
  div.className = 'empty';
  div.textContent = text;
  mediaList.appendChild(div);
  if (currentTab === 'videos') {
    countBadge.textContent = '0 videos';
  }
}

function renderMediaItems(items: DetectedMedia[]): void {
  detectedVideosCount = items.length;
  if (tabVideosBtn) {
    tabVideosBtn.textContent = `Videos (${items.length})`;
  }

  if (items.length === 0) {
    renderEmpty('No video streams detected yet. Play a video on the page to capture it.');
    return;
  }

  mediaList.textContent = '';
  if (currentTab === 'videos') {
    countBadge.textContent = `${items.length} video${items.length === 1 ? '' : 's'}`;
  }

  const sorted = [...items].reverse();

  for (const item of sorted) {
    const card = document.createElement('div');
    card.className = 'card';

    const top = document.createElement('div');
    top.className = 'card-top';

    const badge = document.createElement('span');
    if (item.isDrm) {
      badge.className = 'type-badge drm';
      badge.textContent = 'DRM';
    } else if (item.variants && item.variants.length > 0) {
      badge.className = 'type-badge m3u8';
      badge.textContent = 'HLS MASTER';
    } else {
      badge.className = `type-badge ${item.isMaster ? 'm3u8' : item.type}`;
      badge.textContent = item.isMaster ? 'AUTO / BEST' : item.type.toUpperCase();
    }

    const sizeEl = document.createElement('span');
    sizeEl.className = 'file-size';
    if (item.isDrm) {
      sizeEl.textContent = 'Protected 🔒';
    } else if (item.variants && item.variants.length > 0) {
      sizeEl.textContent = `${item.variants.length} Qualities`;
    } else if (item.type === 'm3u8') {
      sizeEl.textContent = item.isMaster ? 'Adaptive' : 'HLS Stream';
    } else {
      sizeEl.textContent = item.size ? formatBytes(item.size) : 'Stream';
    }

    top.appendChild(badge);
    top.appendChild(sizeEl);

    const nameEl = document.createElement('div');
    nameEl.className = 'filename';
    nameEl.textContent = item.label || item.filename;

    const urlEl = document.createElement('div');
    urlEl.className = 'url-text';
    urlEl.title = item.url;
    urlEl.textContent = item.subtitle ? `${item.subtitle} • ${item.url}` : item.url;

    card.appendChild(top);
    card.appendChild(nameEl);
    card.appendChild(urlEl);

    // If variants exist, render quality chips
    if (!item.isDrm && item.variants && item.variants.length > 0) {
      const variantContainer = document.createElement('div');
      variantContainer.className = 'variant-container';

      const variantTitle = document.createElement('div');
      variantTitle.className = 'variant-title';
      variantTitle.textContent = 'Select Quality to Download:';
      variantContainer.appendChild(variantTitle);

      const chipsBox = document.createElement('div');
      chipsBox.className = 'variant-chips';

      for (const v of item.variants) {
        const chip = document.createElement('button');
        chip.className = `btn-chip ${v.isBest ? 'best' : ''}`;
        chip.type = 'button';
        chip.textContent = `${v.label}${v.bitrateLabel ? ` (${v.bitrateLabel})` : ''}${v.isBest ? ' • BEST' : ''}`;
        chip.title = `Download ${v.label} variant`;

        chip.addEventListener('click', async () => {
          chip.disabled = true;
          chip.textContent = 'Starting...';

          const jobId = `popup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

          try {
            const res = (await chrome.runtime.sendMessage({
              type: 'DOWNLOAD_MEDIA',
              jobId,
              url: v.url,
              filename: v.filename,
              mediaType: 'm3u8',
              tabId: currentTabId ?? item.tabId,
            } as ExtMessage)) as DownloadResponse;

            if (res?.ok) {
              chip.textContent = 'Fetching HLS...';
              chip.classList.add('done');
              setTimeout(() => {
                chip.disabled = false;
                chip.textContent = `${v.label}${v.bitrateLabel ? ` (${v.bitrateLabel})` : ''}${v.isBest ? ' • BEST' : ''}`;
                chip.classList.remove('done');
              }, 2500);
            } else {
              chip.textContent = res?.error ? (res.error.length > 18 ? 'Error' : res.error) : 'Error';
              chip.classList.add('error');
              setTimeout(() => {
                chip.disabled = false;
                chip.textContent = `${v.label}${v.bitrateLabel ? ` (${v.bitrateLabel})` : ''}${v.isBest ? ' • BEST' : ''}`;
                chip.classList.remove('error');
              }, 2500);
            }
          } catch {
            chip.textContent = 'Error';
            chip.classList.add('error');
            setTimeout(() => {
              chip.disabled = false;
              chip.textContent = `${v.label}${v.bitrateLabel ? ` (${v.bitrateLabel})` : ''}${v.isBest ? ' • BEST' : ''}`;
              chip.classList.remove('error');
            }, 2500);
          }
        });

        chipsBox.appendChild(chip);
      }

      variantContainer.appendChild(chipsBox);
      card.appendChild(variantContainer);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';

    // If DRM protected: disabled button
    if (item.isDrm) {
      const drmBtn = document.createElement('button');
      drmBtn.className = 'btn-action btn-action.error';
      drmBtn.type = 'button';
      drmBtn.disabled = true;
      drmBtn.textContent = 'DRM Protected (Unsupported)';
      actions.appendChild(drmBtn);
    } else if (!item.variants || item.variants.length === 0) {
      // Standard single download button
      const downloadBtn = document.createElement('button');
      downloadBtn.className = 'btn-action btn-primary';
      downloadBtn.type = 'button';
      downloadBtn.textContent = 'Download';

      downloadBtn.addEventListener('click', async () => {
        downloadBtn.disabled = true;
        downloadBtn.textContent = 'Starting...';

        const jobId = `popup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        try {
          const res = (await chrome.runtime.sendMessage({
            type: 'DOWNLOAD_MEDIA',
            jobId,
            url: item.url,
            filename: item.filename,
            mediaType: item.type,
            tabId: currentTabId ?? item.tabId,
          } as ExtMessage)) as DownloadResponse;

          if (res?.ok) {
            downloadBtn.textContent = item.type === 'm3u8' ? 'Fetching HLS...' : 'Downloading';
            downloadBtn.classList.add('done');
            setTimeout(() => {
              downloadBtn.disabled = false;
              downloadBtn.textContent = 'Download';
              downloadBtn.classList.remove('done');
            }, 2500);
          } else {
            downloadBtn.textContent = res?.error ? (res.error.length > 18 ? 'Error' : res.error) : 'Error';
            downloadBtn.classList.add('error');
            setTimeout(() => {
              downloadBtn.disabled = false;
              downloadBtn.textContent = 'Download';
              downloadBtn.classList.remove('error');
            }, 2500);
          }
        } catch {
          downloadBtn.textContent = 'Error';
          downloadBtn.classList.add('error');
          setTimeout(() => {
            downloadBtn.disabled = false;
            downloadBtn.textContent = 'Download';
            downloadBtn.classList.remove('error');
          }, 2500);
        }
      });

      actions.appendChild(downloadBtn);
    }

    // Copy URL button
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-action';
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy URL';

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        copyBtn.textContent = 'Copied!';
        copyBtn.classList.add('done');
        setTimeout(() => {
          copyBtn.textContent = 'Copy URL';
          copyBtn.classList.remove('done');
        }, 1800);
      } catch {
        copyBtn.textContent = 'Error';
      }
    });

    actions.appendChild(copyBtn);
    card.appendChild(actions);

    mediaList.appendChild(card);
  }
}

async function loadActiveTabMedia(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      renderEmpty('No active tab detected.');
      return;
    }
    currentTabId = tab.id;
    currentTabUrl = tab.url;

    const sessionKey = `tab_${tab.id}`;
    const data = await chrome.storage.session.get(sessionKey);
    const items: DetectedMedia[] = Array.isArray(data[sessionKey]) ? data[sessionKey] : [];

    renderMediaItems(items);
  } catch {
    renderEmpty('Failed to load detected media from session storage.');
  }
}

async function loadActiveDownloads(): Promise<void> {
  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'GET_ACTIVE_DOWNLOADS',
    } as ExtMessage)) as { downloads?: ActiveDownloadItem[] };
    if (res?.downloads && Array.isArray(res.downloads)) {
      activeDownloads = res.downloads;
      renderOngoingDownloads(activeDownloads);
    }
  } catch {}
}

void loadActiveTabMedia();
void loadActiveDownloads();
