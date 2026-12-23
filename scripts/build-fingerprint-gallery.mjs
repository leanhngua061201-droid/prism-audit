#!/usr/bin/env node
/**
 * Convert the full 166+ model Zenodo CC-BY-4.0 archive (DOI 10.5281/zenodo.21278557)
 * or a ToseaAI-format reference JSON into PrismAudit's canonical gallery format.
 *
 * Usage:
 *   node scripts/build-fingerprint-gallery.mjs <input-file-or-results-dir> [output-json]
 *
 * Output can either replace `src/data/one-token-refs.json` before `npm run pack`,
 * or be imported directly inside the PrismAudit Web UI ("Import Fingerprint JSON").
 */

import fs from 'node:fs';
import path from 'node:path';

const WANT_TASKS = new Set([
  'num100-random',
  'num10-random',
  'num-favorite',
  'color-random',
  'animal-random',
  'city-random',
  'coin-flip',
  'letter-random',
]);

const ALIAS_TO_CANON = {
  'random-number-1-100': 'num100-random',
  'random-number-1-10': 'num10-random',
  'favorite-number': 'num-favorite',
  'random-color': 'color-random',
  'random-animal': 'animal-random',
  'random-city': 'city-random',
  'coin-flip': 'coin-flip',
  'random-letter': 'letter-random',
};

function canonCellId(raw) {
  const parts = String(raw || '').split(':');
  if (parts.length !== 2) return null;
  const task = ALIAS_TO_CANON[parts[0]] || parts[0];
  const lang = parts[1].toLowerCase();
  if (!WANT_TASKS.has(task) || (lang !== 'en' && lang !== 'zh')) return null;
  return `${task}:${lang}`;
}

function parseArgs() {
  const input = process.argv[2];
  const output = process.argv[3] || path.resolve('prism-custom-gallery.json');
  if (!input) {
    console.error('Usage: node scripts/build-fingerprint-gallery.mjs <input-json-or-zenodo-dir> [output.json]');
    process.exit(1);
  }
  return { input: path.resolve(input), output: path.resolve(output) };
}

function ingestJsonObject(obj, modelsOut) {
  // Format 1: { models: { [id]: { model, cells } } } (PrismAudit / ToseaAI)
  if (obj && typeof obj === 'object' && obj.models && typeof obj.models === 'object') {
    for (const [id, entry] of Object.entries(obj.models)) {
      const cells = {};
      for (const [k, v] of Object.entries(entry.cells || {})) {
        const cid = canonCellId(k);
        if (!cid || !v || !v.counts) continue;
        const n = Number(v.n) || Object.values(v.counts).reduce((a, b) => a + Number(b || 0), 0);
        if (n >= 10) cells[cid] = { n, counts: v.counts };
      }
      if (Object.keys(cells).length >= 3) {
        modelsOut[entry.model || id] = {
          model: entry.model || id,
          collectedAt: entry.collectedAt || '2026-07-08',
          channel: entry.channel || 'imported',
          cells,
        };
      }
    }
    return;
  }

  // Format 2: Array of per-cell distribution rows (Zenodo distributions.json)
  if (Array.isArray(obj)) {
    for (const row of obj) {
      if (!row || typeof row !== 'object') continue;
      const model = row.model || row.model_id;
      const task = ALIAS_TO_CANON[row.task] || row.task;
      const lang = String(row.language || row.lang || '').toLowerCase();
      const temp = row.temperature ?? 1;
      if (!model || !WANT_TASKS.has(task) || (lang !== 'en' && lang !== 'zh') || Number(temp) !== 1) continue;
      const n = Number(row.n_valid ?? row.n ?? 0);
      if (n < 10) continue;
      const counts = {};
      const dist = row.counts || row.distribution || row.probs || {};
      for (const [tok, val] of Object.entries(dist)) {
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) continue;
        const c = row.counts ? Math.round(num) : Math.max(1, Math.round(num * n));
        counts[String(tok).trim().toLowerCase()] = (counts[String(tok).trim().toLowerCase()] || 0) + c;
      }
      if (Object.keys(counts).length === 0) continue;
      if (!modelsOut[model]) {
        modelsOut[model] = { model, collectedAt: '2026-07-08', channel: 'zenodo-cc-by-4.0', cells: {} };
      }
      modelsOut[model].cells[`${task}:${lang}`] = { n, counts };
    }
  }
}

const { input, output } = parseArgs();
const stat = fs.statSync(input);
const modelsOut = {};

if (stat.isFile()) {
  const raw = JSON.parse(fs.readFileSync(input, 'utf8'));
  ingestJsonObject(raw, modelsOut);
} else if (stat.isDirectory()) {
  for (const name of fs.readdirSync(input)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(input, name), 'utf8'));
      ingestJsonObject(raw, modelsOut);
    } catch {
      // skip non-matching JSON files
    }
  }
}

const count = Object.keys(modelsOut).length;
if (count === 0) {
  console.error('No valid model fingerprint distributions found in:', input);
  process.exit(1);
}

const payload = {
  formatVersion: 1,
  protocol: 'pamela-v1.0.0',
  source: {
    dataset: 'Single-token output distributions as behavioral fingerprints of large language models',
    author: 'Tomáš Bruckner',
    datasetDoi: '10.5281/zenodo.21278557',
    paper: 'arXiv:2607.10252',
    license: 'CC-BY-4.0',
  },
  models: modelsOut,
};

fs.writeFileSync(output, JSON.stringify(payload), 'utf8');
const kb = (fs.statSync(output).size / 1024).toFixed(1);
console.log(`Built gallery with ${count} models -> ${output} (${kb} KB)`);
