# Brave Media Grabber

A lightweight, high-performance **Manifest V3** Chromium extension designed for **Brave** and Chromium browsers. Features an **IDM-style floating "Download" overlay**, intelligent network stream sniffing, in-browser concurrent **HLS (`.m3u8`) to MP4 remuxing**, image extraction, and strict **Brave Private Window** privacy isolation.

---

## Highlights & Features

- **IDM-Style Floating Overlay Button**:
  - Automatically detects HTML5 `<video>` elements across the page.
  - Injects a sleek, unobtrusive floating pill button positioned over active players.
  - Encapsulated inside a closed **Shadow DOM (`attachShadow({ mode: 'closed' })`)** to ensure host page styles never leak or distort the UI.
  - Works seamlessly inside nested `<iframe>` players via `all_frames: true`.
- **Intelligent Media Sniffing**:
  - Intercepts video network traffic via `chrome.webRequest` (`.mp4`, `.webm`, `.m3u8`, `.mp3`, etc.).
  - Captures and replicates session request headers (`Referer`, `Origin`, `User-Agent`) to prevent CDN hotlink protection errors (`403 Forbidden`).
- **In-Browser HLS (`.m3u8`) Downloader & Remuxer**:
  - Parses Master playlists and exposes multi-resolution stream variants (e.g. 1080p, 720p, 480p, 360p, Bitrate).
  - Downloads HLS TS segments concurrently with adaptive concurrency control.
  - Remuxes segments into a clean, seekable `.mp4` file directly in the browser via an **Offscreen Document** using `mux.js`.
  - Built-in CRC32 stream validation and in-place download cancellation.
- **Strict DRM Guardrail**:
  - Inspects M3U8 tags for encryption keys and proprietary DRM schemes (Widevine, FairPlay, PlayReady, `SAMPLE-AES`).
  - Displays a clean "DRM Protected" disabled state instead of producing broken, unplayable files.
- **Images Tab & Batch Downloader**:
  - Toolbar popup includes an image gallery scanner for the active tab.
  - Filter images by dimensions, preview thumbnails, and batch download.
- **Zero History Leakage (Brave Private / Incognito)**:
  - Architecture uses `"incognito": "split"` to keep private window storage, network headers, and sessions strictly isolated from normal browsing profiles.
  - Alerts user with a configuration banner if incognito access has not yet been toggled on in extension settings.
- **Zero Framework Overhead**:
  - Pure Vanilla TypeScript compiled with `esbuild`. No heavy UI frameworks (React/Vue) or runtime bloat.

---

## Repository Structure

```text
media-grabber-ext/
├── assets/                  # High-resolution icons and SVG sources
├── src/
│   ├── background.ts        # Service worker: sniffer, header cache, DNR rules, job coordination
│   ├── content.ts           # Content script: video detector & closed Shadow DOM overlay
│   ├── crc32.ts             # CRC-32 integrity computation for downloaded streams
│   ├── hls-downloader.ts    # HLS parser, concurrent chunk fetcher, mux.js MP4 remuxer
│   ├── m3u8-parser.ts       # M3U8 variant selector and DRM marker detector
│   ├── muxjs.d.ts           # TypeScript type definitions for mux.js
│   ├── offscreen.html       # Offscreen DOM host for background audio/video remuxing
│   ├── offscreen.ts         # Offscreen processing worker (remuxing & image downloads)
│   ├── popup.html           # Toolbar popup interface
│   ├── popup.ts             # Popup logic: media list, quality selector, image grabber
│   └── types.ts             # Shared message contracts, media models, and helper functions
├── build.mjs                # Fast esbuild build pipeline & procedural PNG icon generator
├── manifest.json            # Manifest V3 configuration
├── package.json             # NPM dependencies and scripts
├── tsconfig.json            # TypeScript configuration
└── AGENT.md                 # Project technical specifications & architecture guide
```

---

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (version 18 or newer recommended)
- [npm](https://www.npmjs.com/) (bundled with Node.js)

### 1. Install Dependencies

```bash
npm install
```

### 2. Build the Extension

To compile the TypeScript source files and bundle static assets into the `dist/` directory:

```bash
npm run build
```

For continuous development with automatic rebuilds on file changes:

```bash
npm run watch
```

To run TypeScript type checks:

```bash
npm run typecheck
```

---

## Loading into Brave / Chrome

1. Open your browser and navigate to the Extensions management page:
   - **Brave**: `brave://extensions`
   - **Chrome**: `chrome://extensions`
2. Enable **Developer mode** using the toggle switch in the top right corner.
3. Click the **Load unpacked** button.
4. Select the `dist/` folder inside this project directory (`media-grabber-ext/dist`).
5. *(Important for Brave Private Browsing)*:
   - Click **Details** on the installed **Brave Media Grabber** card.
   - Scroll down and toggle on **Allow in Private** (or **Allow in incognito**).

---

## How It Works

```mermaid
flowchart TD
    A["Webpage / IFrame Video Player"] -->|"Discovers <video>"| B["Content Script (content.ts)"]
    B -->|"Injects Shadow DOM"| C["Floating 'Download' Pill"]
    
    D["Network Traffic (MP4 / M3U8)"] -->|"webRequest sniffer"| E["Background Service Worker (background.ts)"]
    E -->|"Associates URL & Headers"| B
    
    C -->|"User Clicks Download"| E
    E -->|"Delegates to Offscreen Host"| F["Offscreen Document (offscreen.ts)"]
    F -->|"Fetch Segments + mux.js"| G["Remux to Seekable MP4"]
    G -->|"chrome.downloads.download"| H["User Downloads Folder"]
```

1. **Detection**: `content.ts` watches the DOM for active `<video>` elements using MutationObservers and playback events.
2. **Sniffing**: `background.ts` inspects incoming network requests matching known media patterns (`.mp4`, `.webm`, `.m3u8`), storing the headers needed to bypass hotlinking restrictions.
3. **Overlay**: The floating button displays the stream format and available resolutions directly on the player.
4. **Remuxing & Saving**: HLS streams are downloaded chunk-by-chunk in an offscreen document, converted to standard MP4 via `mux.js`, and handed over to Chrome's native download manager.

---

## License

[MIT](LICENSE) © 2026 Joshwa Facistol
