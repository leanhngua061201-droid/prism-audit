import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const BUILD_DIR = path.join(ROOT, 'build');
const DIST_DIR = path.join(ROOT, 'dist');
const WEB_DIR = path.join(ROOT, 'web');

const PLATFORM = process.platform;
const ARCH = process.arch;

function resolveOutputBinaryName() {
  if (PLATFORM === 'win32') return `PrismAudit-win-${ARCH}.exe`;
  if (PLATFORM === 'darwin') return `PrismAudit-macos-${ARCH}`;
  return `PrismAudit-${PLATFORM}-${ARCH}`;
}

const BIN_NAME = resolveOutputBinaryName();
const BIN_PATH = path.join(DIST_DIR, BIN_NAME);

fs.mkdirSync(BUILD_DIR, { recursive: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

// Minimal pure-JS PNG-in-ICO Cobalt Prism icon generator (64x64 RGBA)
function makeCobaltPrismPng(size = 64) {
  const rgba = new Uint8Array(size * size * 4);
  const put = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    const alpha = a / 255;
    rgba[i] = Math.round(r * alpha + rgba[i] * (1 - alpha));
    rgba[i + 1] = Math.round(g * alpha + rgba[i + 1] * (1 - alpha));
    rgba[i + 2] = Math.round(b * alpha + rgba[i + 2] * (1 - alpha));
    rgba[i + 3] = Math.min(255, Math.round(a + rgba[i + 3] * (1 - alpha)));
  };

  // Rounded deep cobalt badge background
  const rad = Math.round(size * 0.22);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x < rad ? rad - x : x >= size - rad ? x - (size - rad - 1) : 0;
      const dy = y < rad ? rad - y : y >= size - rad ? y - (size - rad - 1) : 0;
      if (dx * dx + dy * dy <= rad * rad) {
        const t = (x + y) / (size * 2);
        const r = Math.round(9 + t * 24);
        const g = Math.round(24 + t * 62);
        const b = Math.round(76 + t * 140);
        put(x, y, r, g, b, 255);
      }
    }
  }

  // Luminous prism triangle
  const top = [size * 0.5, size * 0.16];
  const left = [size * 0.17, size * 0.8];
  const right = [size * 0.83, size * 0.8];
  const cross = (ax, ay, bx, by, px, py) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c1 = cross(top[0], top[1], right[0], right[1], x, y);
      const c2 = cross(right[0], right[1], left[0], left[1], x, y);
      const c3 = cross(left[0], left[1], top[0], top[1], x, y);
      const inside = c1 >= 0 && c2 >= 0 && c3 >= 0;
      if (inside) {
        const dMin = Math.min(Math.abs(c1), Math.abs(c2), Math.abs(c3)) / (size * 0.65);
        if (dMin < 2.6) {
          put(x, y, 219, 234, 254, 245); // bright prism rim
        } else {
          const facet = x < size * 0.5 ? [59, 130, 246, 175] : [147, 197, 253, 130];
          put(x, y, facet[0], facet[1], facet[2], facet[3]);
        }
      }
    }
  }

  // Encode RGBA PNG
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuf, size = 64) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(1, 4); // 1 image
  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(6 + 16, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

function findRceditBinary() {
  if (PLATFORM !== 'win32') return null;
  const localMod = path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');
  if (fs.existsSync(localMod)) return localMod;
  const localCache = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
  if (fs.existsSync(localCache)) {
    for (const dir of fs.readdirSync(localCache)) {
      const candidate = path.join(localCache, dir, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runCmd(cmd, args, cwd = ROOT) {
  if (PLATFORM === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    execFileSync(comspec, ['/d', '/s', '/c', cmd, ...args], { cwd, stdio: 'inherit' });
  } else {
    execFileSync(cmd, args, { cwd, stdio: 'inherit' });
  }
}

console.log(`[1/6] Generating Cobalt Prism icon (.ico) for target ${PLATFORM}/${ARCH}...`);
const icoBuf = wrapPngAsIco(makeCobaltPrismPng(64), 64);
const icoPath = path.join(BUILD_DIR, 'prism-icon.ico');
fs.writeFileSync(icoPath, icoBuf);
fs.writeFileSync(path.join(WEB_DIR, 'favicon.ico'), icoBuf);

console.log('[2/6] Bundling TypeScript backend with standard esbuild...');
runCmd('npx', [
  '--no-install',
  'esbuild',
  'src/main.ts',
  '--bundle',
  '--platform=node',
  '--format=cjs',
  '--target=node24',
  '--external:node:sea',
  '--outfile=build/prism-audit.cjs',
]);

console.log('[3/6] Generating Node 24 native SEA blob with static assets...');
const seaConfigPath = path.join(BUILD_DIR, 'sea-config.json');
const blobPath = path.join(BUILD_DIR, 'prism-prep.blob');
const seaConfig = {
  main: 'build/prism-audit.cjs',
  output: 'build/prism-prep.blob',
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets: {
    'index.html': 'web/index.html',
    'theme.css': 'web/theme.css',
    'i18n.js': 'web/i18n.js',
    'studio.js': 'web/studio.js',
    'image-studio.js': 'web/image-studio.js',
    'report-export.js': 'web/report-export.js',
    'favicon.ico': 'web/favicon.ico',
    'trust-lists.json': 'src/image/trust-lists.json',
    'one-token-refs.json': 'src/data/one-token-refs.json',
  },
};
fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { cwd: ROOT, stdio: 'inherit' });

console.log(`[4/6] Copying Node 24 runtime to dist/${BIN_NAME}...`);
fs.copyFileSync(process.execPath, BIN_PATH);

console.log('[5/6] Applying platform metadata / signature prep...');
if (PLATFORM === 'win32') {
  const rceditBin = findRceditBinary();
  if (rceditBin) {
    execFileSync(
      rceditBin,
      [
        BIN_PATH,
        '--set-icon',
        icoPath,
        '--set-version-string',
        'ProductName',
        'PrismAudit',
        '--set-version-string',
        'FileDescription',
        'PrismAudit — LLM & Image API Relay Forensic Auditor',
        '--set-version-string',
        'CompanyName',
        'PrismAudit Clean-Room Studio',
        '--set-file-version',
        '1.3.0.0',
        '--set-product-version',
        '1.3.0.0',
      ],
      { stdio: 'inherit' },
    );
  } else {
    console.warn('Warning: rcedit-x64.exe not found; skipping custom Windows PE icon.');
  }
} else if (PLATFORM === 'darwin') {
  fs.chmodSync(BIN_PATH, 0o755);
  execFileSync('codesign', ['--remove-signature', BIN_PATH], { stdio: 'inherit' });
} else {
  fs.chmodSync(BIN_PATH, 0o755);
}

console.log('[6/6] Injecting SEA payload via postject...');
const postjectArgs = [
  '--yes',
  'postject',
  BIN_PATH,
  'NODE_SEA_BLOB',
  blobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (PLATFORM === 'darwin') {
  postjectArgs.push('--macho-segment-name', 'NODE_SEA');
}
runCmd('npx', postjectArgs);

if (PLATFORM === 'darwin') {
  console.log('Re-signing macOS Mach-O binary with ad-hoc signature...');
  execFileSync('codesign', ['--sign', '-', BIN_PATH], { stdio: 'inherit' });
  fs.chmodSync(BIN_PATH, 0o755);
} else if (PLATFORM !== 'win32') {
  fs.chmodSync(BIN_PATH, 0o755);
}

const stat = fs.statSync(BIN_PATH);
console.log(`\nDone! Built standalone binary: ${BIN_PATH} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)\n`);
