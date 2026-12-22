import fs from 'node:fs';
import path from 'node:path';

interface SeaModule {
  isSea(): boolean;
  getAsset(key: string, encoding: 'utf8'): string;
  getRawAsset(key: string): ArrayBuffer;
}

function loadSea(): SeaModule | null {
  try {
    // Native Node 24 SEA module — zero custom bundle loaders!
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sea') as SeaModule;
    return typeof mod?.isSea === 'function' && mod.isSea() ? mod : null;
  } catch {
    return null;
  }
}

export interface StaticAssetPayload {
  contentType: string;
  body: Buffer;
}

const MIME_MAP: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'theme.css': 'text/css; charset=utf-8',
  'i18n.js': 'application/javascript; charset=utf-8',
  'studio.js': 'application/javascript; charset=utf-8',
  'image-studio.js': 'application/javascript; charset=utf-8',
  'report-export.js': 'application/javascript; charset=utf-8',
  'favicon.ico': 'image/x-icon',
};

const BINARY_ASSETS = new Set(['favicon.ico']);

export function resolveWebAsset(assetName: string, sessionToken: string, devWebRoot: string): StaticAssetPayload | null {
  const cleanName = assetName.replace(/^\/+/, '') || 'index.html';
  const contentType = MIME_MAP[cleanName];
  if (!contentType) return null;

  const sea = loadSea();
  let buf: Buffer | null = null;

  if (sea) {
    try {
      if (BINARY_ASSETS.has(cleanName)) {
        buf = Buffer.from(sea.getRawAsset(cleanName));
      } else {
        buf = Buffer.from(sea.getAsset(cleanName, 'utf8'), 'utf8');
      }
    } catch {
      buf = null;
    }
  } else {
    const filePath = path.join(devWebRoot, cleanName);
    if (fs.existsSync(filePath)) {
      buf = fs.readFileSync(filePath);
    }
  }

  if (!buf) return null;

  if (cleanName === 'index.html') {
    const html = buf.toString('utf8');
    const injected = html.replace(
      '<!--PRISM_BOOT_TOKEN-->',
      `<script>window.__PRISM_TOKEN__=${JSON.stringify(sessionToken)};</script>`,
    );
    return { contentType, body: Buffer.from(injected, 'utf8') };
  }

  return { contentType, body: buf };
}
