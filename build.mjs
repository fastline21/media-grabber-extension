import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const isWatch = process.argv.includes('--watch');

/**
 * Generates high-quality RGBA PNG icons without external dependencies:
 * Dark slate squircle (#0b0f19 / #0f172a) with crisp violet-to-cyan (#6366f1 -> #38bdf8) arrow.
 */
function generateIconPng(size) {
  const width = size;
  const height = size;
  const raw = Buffer.alloc((width * 4 + 1) * height);

  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = size * 0.26;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // PNG filter type: None

    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;

      // Squircle SDF
      const dx = Math.max(Math.abs(x - cx) - (width / 2 - radius), 0);
      const dy = Math.max(Math.abs(y - cy) - (height / 2 - radius), 0);
      const dist = Math.hypot(dx, dy);

      if (dist > radius) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const nx = x / width;
      const ny = y / height;

      // Arrow geometry: shaft, chevron head, tray
      const inShaft = nx >= 0.43 && nx <= 0.57 && ny >= 0.22 && ny <= 0.52;
      const inHead =
        ny >= 0.44 &&
        ny <= 0.69 &&
        Math.abs(nx - 0.5) <= (0.69 - ny) * 1.15;
      const inTray = nx >= 0.25 && nx <= 0.75 && ny >= 0.76 && ny <= 0.84;

      // Shield outline faint hint
      const distShieldCenter = Math.abs(nx - 0.5);
      const inShield = ny >= 0.18 && ny <= 0.88 && distShieldCenter <= 0.38 && (distShieldCenter > 0.33 || ny > 0.84);

      if (inShaft || inHead || inTray) {
        // Linear gradient from #818cf8 (129, 140, 248) -> #38bdf8 (56, 189, 248)
        const t = (nx + ny) / 2;
        raw[px] = Math.round(129 * (1 - t) + 56 * t);
        raw[px + 1] = Math.round(140 * (1 - t) + 189 * t);
        raw[px + 2] = 248;
        raw[px + 3] = 255;
      } else if (inShield && size >= 48) {
        raw[px] = 99;
        raw[px + 1] = 102;
        raw[px + 2] = 241;
        raw[px + 3] = 40; // subtle hint
      } else {
        // Dark slate background: #0f172a (15, 23, 42) to #0b0f19
        const isBorder = dist > radius - 1.2 || x <= 1 || x >= width - 2 || y <= 1 || y >= height - 2;
        if (isBorder) {
          raw[px] = 255;
          raw[px + 1] = 255;
          raw[px + 2] = 255;
          raw[px + 3] = 28;
        } else {
          raw[px] = 15;
          raw[px + 1] = 23;
          raw[px + 2] = 42;
          raw[px + 3] = 255;
        }
      }
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[n] = c >>> 0;
  }

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function copyStaticAssets() {
  mkdirSync('dist/icons', { recursive: true });
  mkdirSync('assets/icons', { recursive: true });
  copyFileSync('src/popup.html', 'dist/popup.html');
  copyFileSync('src/offscreen.html', 'dist/offscreen.html');
  copyFileSync('manifest.json', 'dist/manifest.json');

  for (const size of [16, 48, 128]) {
    const png = generateIconPng(size);
    writeFileSync(`dist/icons/icon${size}.png`, png);
    writeFileSync(`assets/icons/icon${size}.png`, png);
  }
}

// Phase 3 & 4 & 5: background.ts, content.ts, popup.ts, offscreen.ts
const buildOptions = {
  entryPoints: [
    'src/background.ts',
    'src/content.ts',
    'src/popup.ts',
    'src/offscreen.ts',
  ],
  bundle: true,
  outdir: 'dist',
  format: 'iife',
  target: ['chrome120'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
};

copyStaticAssets();

if (isWatch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log('Watching for changes...');
} else {
  await esbuild.build(buildOptions);
}
