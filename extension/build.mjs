import * as esbuild from "esbuild";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "dist");
const iconsSrcDir = resolve(__dirname, "icons");
const iconsDistDir = resolve(distDir, "icons");

/**
 * Generates a clean-room flat Tokyo Night PNG icon (5-bar waveform) using
 * Node's built-in zlib so unpacked builds never depend on external assets.
 */
function generateIconPng(size) {
  const bg = [0x1a, 0x1b, 0x26, 0xff]; // #1a1b26
  const border = [0x29, 0x2e, 0x42, 0xff]; // #292e42
  const accent = [0x7a, 0xa2, 0xf7, 0xff]; // #7aa2f7
  const active = [0xbb, 0x9a, 0xf7, 0xff]; // #bb9af7

  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = Math.max(2, Math.round(size * 0.22));
  const barHeights = [0.28, 0.52, 0.68, 0.46, 0.32];
  const barWidth = Math.max(1, Math.round(size * 0.085));
  const gap = Math.max(1, Math.round(size * 0.065));
  const totalBarsWidth = barWidth * 5 + gap * 4;
  const startX = Math.floor((size - totalBarsWidth) / 2);

  function insideRoundedRect(x, y, w, h, r) {
    const cx = Math.max(r, Math.min(w - 1 - r, x));
    const cy = Math.max(r, Math.min(h - 1 - r, y));
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  }

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4);
    raw[rowOffset] = 0; // PNG filter type 0 (None)

    for (let x = 0; x < size; x++) {
      const pxOffset = rowOffset + 1 + x * 4;

      if (!insideRoundedRect(x, y, size, size, radius)) {
        raw[pxOffset] = 0;
        raw[pxOffset + 1] = 0;
        raw[pxOffset + 2] = 0;
        raw[pxOffset + 3] = 0;
        continue;
      }

      const isInner =
        x >= 1 &&
        y >= 1 &&
        x < size - 1 &&
        y < size - 1 &&
        insideRoundedRect(x - 1, y - 1, size - 2, size - 2, Math.max(1, radius - 1));

      let color = isInner ? bg : border;

      for (let b = 0; b < 5; b++) {
        const bx0 = startX + b * (barWidth + gap);
        const bx1 = bx0 + barWidth;
        const bh = Math.max(2, Math.round(size * barHeights[b]));
        const by0 = Math.floor((size - bh) / 2);
        const by1 = by0 + bh;
        if (x >= bx0 && x < bx1 && y >= by0 && y < by1) {
          color = b === 2 ? active : accent;
          break;
        }
      }

      raw[pxOffset] = color[0];
      raw[pxOffset + 1] = color[1];
      raw[pxOffset + 2] = color[2];
      raw[pxOffset + 3] = color[3];
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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

  function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function build() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(resolve(distDir, "background"), { recursive: true });
  mkdirSync(resolve(distDir, "content"), { recursive: true });
  mkdirSync(resolve(distDir, "popup"), { recursive: true });
  mkdirSync(iconsSrcDir, { recursive: true });
  mkdirSync(iconsDistDir, { recursive: true });

  // Ensure clean-room icons exist in ./icons/ and copy to ./dist/icons/
  for (const size of [16, 32, 48, 128]) {
    const iconName = `icon-${size}.png`;
    const srcIcon = resolve(iconsSrcDir, iconName);
    if (!existsSync(srcIcon)) {
      writeFileSync(srcIcon, generateIconPng(size));
    }
    copyFileSync(srcIcon, resolve(iconsDistDir, iconName));
  }

  // Bundle Background Service Worker (ESM for MV3 module service worker)
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/background/sw.ts")],
    outfile: resolve(distDir, "background/sw.js"),
    bundle: true,
    format: "esm",
    target: "chrome120",
    platform: "browser",
    logLevel: "info",
  });

  // Bundle Content Script (IIFE for MV3 content_scripts, inline Shadow DOM CSS)
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/content/index.ts")],
    outfile: resolve(distDir, "content/index.js"),
    bundle: true,
    format: "iife",
    target: "chrome120",
    platform: "browser",
    loader: { ".css": "text" },
    logLevel: "info",
  });

  // Bundle Popup Script
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/popup/popup.ts")],
    outfile: resolve(distDir, "popup/popup.js"),
    bundle: true,
    format: "iife",
    target: "chrome120",
    platform: "browser",
    logLevel: "info",
  });

  // Copy static manifest & popup HTML
  copyFileSync(resolve(__dirname, "manifest.json"), resolve(distDir, "manifest.json"));
  copyFileSync(
    resolve(__dirname, "src/popup/popup.html"),
    resolve(distDir, "popup/popup.html")
  );

  console.log("TuiTTS unpacked extension built successfully in ./dist/");
}

build().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
