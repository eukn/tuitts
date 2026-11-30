import * as esbuild from "esbuild";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distRoot = resolve(__dirname, "dist");
const iconsSrcDir = resolve(__dirname, "icons");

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
    raw[rowOffset] = 0;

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
        insideRoundedRect(
          x - 1,
          y - 1,
          size - 2,
          size - 2,
          Math.max(1, radius - 1)
        );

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
  ihdr[8] = 8;
  ihdr[9] = 6;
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

function ensureSourceIcons() {
  mkdirSync(iconsSrcDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const srcIcon = resolve(iconsSrcDir, `icon-${size}.png`);
    if (!existsSync(srcIcon)) {
      writeFileSync(srcIcon, generateIconPng(size));
    }
  }
}

async function buildTarget(target) {
  const targetDir = resolve(distRoot, target);
  const manifestSrc =
    target === "firefox"
      ? resolve(__dirname, "manifest.firefox.json")
      : resolve(__dirname, "manifest.chrome.json");

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(resolve(targetDir, "content"), { recursive: true });
  mkdirSync(resolve(targetDir, "popup"), { recursive: true });
  mkdirSync(resolve(targetDir, "icons"), { recursive: true });

  ensureSourceIcons();
  for (const size of [16, 32, 48, 128]) {
    const iconName = `icon-${size}.png`;
    copyFileSync(
      resolve(iconsSrcDir, iconName),
      resolve(targetDir, "icons", iconName)
    );
  }

  const browserTarget = target === "firefox" ? "firefox140" : "chrome120";
  const swFormat = target === "firefox" ? "iife" : "esm";

  // Bundle Background Script -> sw.js
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/background/sw.ts")],
    outfile: resolve(targetDir, "sw.js"),
    bundle: true,
    format: swFormat,
    target: browserTarget,
    platform: "browser",
    logLevel: "info",
  });

  // Bundle Content Script -> content/index.js
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/content/index.ts")],
    outfile: resolve(targetDir, "content/index.js"),
    bundle: true,
    format: "iife",
    target: browserTarget,
    platform: "browser",
    loader: { ".css": "text" },
    logLevel: "info",
  });

  // Bundle Popup Script -> popup/popup.js
  await esbuild.build({
    entryPoints: [resolve(__dirname, "src/popup/popup.ts")],
    outfile: resolve(targetDir, "popup/popup.js"),
    bundle: true,
    format: "iife",
    target: browserTarget,
    platform: "browser",
    logLevel: "info",
  });

  copyFileSync(manifestSrc, resolve(targetDir, "manifest.json"));
  copyFileSync(
    resolve(__dirname, "src/popup/popup.html"),
    resolve(targetDir, "popup/popup.html")
  );

  console.log(`Built ${target} extension in ./dist/${target}/`);
}

function collectFilesRecursively(baseDir, currentDir = baseDir) {
  const entries = readdirSync(currentDir).sort();
  const files = [];
  for (const name of entries) {
    const fullPath = resolve(currentDir, name);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      files.push(...collectFilesRecursively(baseDir, fullPath));
    } else if (st.isFile()) {
      const relPosix = relative(baseDir, fullPath).split(sep).join(posix.sep);
      files.push({ fullPath, relPosix });
    }
  }
  return files;
}

/**
 * Pure Node.js PKZIP archive generator so `npm run package:firefox` produces a
 * root-level WebExtension archive (manifest.json at archive root) on any OS.
 */
function createZipFromDirectory(sourceDir, outZipPath) {
  const files = collectFilesRecursively(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const dosTime = 12 << 11; // 12:00:00
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 29;

  for (const file of files) {
    const rawData = readFileSync(file.fullPath);
    const deflated = deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const compMethod = useDeflate ? 8 : 0;
    const compData = useDeflate ? deflated : rawData;
    const fileCrc = crc32(rawData);
    const nameBuf = Buffer.from(file.relPosix, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(compMethod, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, compData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Made by Unix 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed 2.0
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(compMethod, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External Unix 0644
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  mkdirSync(dirname(outZipPath), { recursive: true });
  writeFileSync(
    outZipPath,
    Buffer.concat([...localParts, centralBuffer, eocd])
  );
  console.log(
    `Packaged Firefox extension (${files.length} files) -> ${outZipPath}`
  );
}

async function main() {
  const mode = process.argv[2] || "all";

  if (mode === "chrome") {
    await buildTarget("chrome");
  } else if (mode === "firefox") {
    await buildTarget("firefox");
  } else if (mode === "package-firefox") {
    await buildTarget("firefox");
    createZipFromDirectory(
      resolve(distRoot, "firefox"),
      resolve(distRoot, "tuitts-firefox.zip")
    );
  } else if (mode === "all") {
    await buildTarget("chrome");
    await buildTarget("firefox");
  } else {
    throw new Error(
      `Unknown build mode '${mode}'. Expected: all, chrome, firefox, or package-firefox`
    );
  }
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
