# AGENT.md — Brave Private-Ready Media Grabber (IDM-Style Overlay)

## 1. Mission & Core UX

Build a lightweight, Manifest V3 Chromium extension for **Brave** (Windows & Linux) that replicates IDM's **"Download this video"** floating button:

- Automatically detects playable videos (`.mp4`, `.webm`, `.m3u8`) on any webpage—including inside `<iframe>` players.
- Injects a clean, unobtrusive floating **"Download Video"** pill at the top-right corner of the video player whenever a downloadable stream is detected.
- Works seamlessly in **Brave Private Windows** with **zero history/URL leakage** to disk or regular windows.

---

## 2. Tech Stack & Constraints

- **Platform:** Manifest V3 (Brave / Chromium).
- **Language:** Vanilla TypeScript (compiled with `esbuild` or `vite` to zero-dependency JS). No React/Vue bloat.
- **UI Isolation:** **Shadow DOM (`attachShadow({ mode: 'closed' })`)** for the floating button so host page CSS never breaks styling or layout.
- **DRM Guardrail:** Strictly skip DRM-encrypted streams (Widevine, PlayReady, FairPlay, `SAMPLE-AES`). If detected, do not show a broken download button (or show a disabled "DRM Protected" state).

---

## 3. Repository Structure

```text
/
├── manifest.json           # MV3 manifest (split incognito, all_frames, webRequest)
├── src/
│   ├── background.ts       # Service worker: webRequest sniffer, tab/frame registry, download trigger
│   ├── content.ts          # Finds <video> elements, renders Shadow DOM IDM-style button
│   ├── hls-downloader.ts   # In-browser HLS (.m3u8) parser + concurrent segment fetcher/remuxer
│   ├── popup.html / .ts    # Fallback toolbar popup listing all videos detected in active tab
│   └── types.ts            # Shared message & media metadata interfaces
├── package.json
└── AGENT.md
```
