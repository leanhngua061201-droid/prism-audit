<div align="center">

# PrismAudit

**Clean-Room LLM & Image-Generation API Relay Forensic Auditor & Quality Center**

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/leanhngua061201-droid/prism-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/leanhngua061201-droid/prism-audit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/leanhngua061201-droid/prism-audit?logo=github)](https://github.com/leanhngua061201-droid/prism-audit/releases)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

---

## Why PrismAudit?

Third-party LLM & image-generation API relays frequently engage in opaque cost-cutting:
- **Silent Model Substitution**: routing flagship requests to cheaper or cross-vendor models.
- **Hidden Downgrades**: locking reasoning effort, silently truncating long contexts, injecting hidden system prompts, or breaking prompt cache stickiness across rotating pools.
- **Image Pipeline Tampering**: stripping native RGBA transparency (or painting fake gray/white checkerboards), billing `high` quality while serving `low`, returning pass-through unedited masks on `/edits`, or **probe-aware routing** (sending known test prompts to official accounts while downgrading everyday work).

**PrismAudit** combines **zero-dependency cryptographic verification** with **everyday real-work auditing and long-term relay reputation tracking**:
- **Pure-TypeScript, Zero Runtime Dependencies**: built-in PNG/JPEG/WebP binary parser, RFC 8949 CBOR decoder, ISO/IEC 19566-5 JUMBF extractor (including multi-segment JPEG XT `APP11` >64 KB), and Node 24 native `COSE_Sign1` + X.509 certificate chain + RFC 3161 TSA verification.
- **Independent Multi-Axis Verdicts**: separates Authenticity Grade (with Hard Veto gates) from Usability Fitness, never conflates "missing credentials" with "forged", and never overclaims an exact sub-model when C2PA only certifies a model family.
- **Single-File Portable Binaries & Bilingual UI (`EN / 中文`)**: compiled via `esbuild` + Node 24 `node:sea` for **Windows (`x64`)**, **macOS (`Apple Silicon`)**, and **Linux (`x64`)**, with 100% offline C2PA verification and RAM-only API keys.

---

## Key Capabilities

### 1. LLM API Relay Forensics (10 Core Probes + One-Token Behavioral Fingerprinting)
- **Dual-Track Verdict**:
  - **Trust Grade (`S / A / B / C / F`) + Hard Veto Gate**: instantly flags forged/tampered reasoning signatures accepted without error, explicit vision-modality rejections on claimed multimodal flagships, cross-vendor tokenizer substitution, or fabricated response schemas.
  - **Usability Fitness (`0–100`)**: independently diagnoses locked reasoning effort, silent context truncation, bimodal pool jitter, and cache collapse.
- **One-Token Behavioral Fingerprint Attribution (`v1.3`, `arXiv:2607.10252`)**:
  - **Zero `logprobs` required**: samples ultra-cheap single-word answers at `temperature=1.0` following the exact PAMELA `v1.0.0` prompt protocol with reasoning-model thinking disable & fallback, RPM-safe adaptive concurrency, and bootstrap Split-Half JSD noise calibration.
  - **Bundled + Extensible Reference Gallery**: ships with CC-BY-4.0 reference distributions across global & Chinese LLMs (Claude 4.5, GPT-4o, Gemini 2.5, DeepSeek, Qwen3, GLM-4.5, Kimi-K2, Llama 3.1, Mistral), includes `scripts/build-fingerprint-gallery.mjs` to import the full **166+ model Zenodo archive** locally offline, and lets you capture & save new 2026 models (e.g. DeepSeek-V4 / GLM-5.5) with one click.
- **10 Original Zero-`eval` / Zero-`node:vm` Probes**:
  1. `crypto-handshake` — reasoning signature generation, byte-tamper roundtrip validation, parallel tool calls & HTTP header forensics.
  2. `optical-captcha` — live pure-TS `zlib` 440×200 4-quadrant color & unambiguous 6-char reversed vision challenge.
  3. `codec-ratio` — `1×` vs `2×` differential tokenizer slope coordinates + hidden system-prompt intercept detection.
  4. `logic-forge` — procedural stack-VM bytecode, 6-node DAG shortest path, unique 4×4 scheduling & multi-step cipher.
  5. `audit-review` — zero-execution static bug hunting (token bucket, interval merge, sliding window).
  6. `effort-ladder` — 5×5 obstacle grid DP reasoning elasticity across effort tiers.
  7. `temporal-horizon` — global tech cutoff milestones (4-way MCQ + `UNKNOWN` abstention) + synthetic anti-hallucination IDs.
  8. `context-retention` — 32K / 64K / 96K / 128K multi-hop ledger entry/reversal/deduction aggregation.
  9. `cohort-telemetry` — streaming TTFT/TPS, bimodal pool clustering, conditional injection delta & Hellinger/JSD DNA matrix.
  10. `cache-endurance` — randomized ~3K-token JSON Schema multi-round prompt cache stickiness (with Anthropic `cache_control` support).
- **Multi-Relay Same-Seed Arena & Sanitized Baseline Library**: run 2–5 endpoints concurrently with an identical seed and compare Hellinger/JSD homology without ever storing URLs or API keys.

### 2. Image-Generation Forensics & Relay Quality Center (`v1.2`)
- **Built-in Official C2PA Conformance Program Trust Lists**:
  - Bundles **38 Official Signer Root/ICA CAs + 27 Official TSA CAs** (OpenAI / SSL.com / Trufo, Google LLC, Adobe, DigiCert, Sony, Leica, Nikon, Microsoft, etc.) with full cryptographic X.509 parent-root chain verification.
  - Supports **PNG (`caBX`)**, **multi-segment JPEG XT (`APP11`, >64 KB JUMBF reassembly)**, and **WebP (`C2PA`)**.
  - Verifies `COSE_Sign1` (`PS256/384/512`, `ES256/384/512`, `Ed25519`), `c2pa.claim.v2` assertion hashes, whole-file `SHA-256` data binding (altering 1 pixel with valid CRC immediately triggers `FILE_BINDING_MISMATCH`), and strictly separates `c2pa.actions` asserted timestamps from `RFC 3161` TSA timestamps.
- **Four Production Audit Workflows**:
  - **Single Probe & Real-Work Prompt Auditing**: 8-choose-4 color-tile challenge (1,680 anti-replay permutations), native 4-channel RGBA / fake-checkerboard detector, `1024×1024` edit mask fidelity — plus **Real-Work Prompt Mode** so you generate real assets for work while PrismAudit verifies C2PA & hashes simultaneously, defeating probe-aware routing.
  - **Zero-Cost Batch Offline Folder Scanner**: drop 10–100+ saved everyday generations locally (**0 network, $0 cost**) to compute official C2PA coverage rate, integrity anomalies, ComfyUI/SD metadata leaks, and `SHA-256` duplicate deliveries, exportable to CSV/JSON.
  - **Shuffled Multi-Channel Blind Compare & Split-Curtain Loupe**: includes 3 high-discrimination presets (dense micro-typography poster, exact multi-object count, glass refraction macro), hides relay origins behind randomized slots, offers a synced `1× / 2×` split-curtain zoom loupe, and reveals channels + C2PA bills after rating.
  - **Long-Term Relay Reputation Dossier**: locally tracks sanitized per-channel C2PA coverage, tamper rate, duplicate rate, usable rate, and **Effective Cost per Usable Image** (`unitPrice ÷ usableRate`).

---

## Interface Preview

| Full LLM Forensic Audit (`EN / 中文`) | Image Forensics & C2PA Verifier |
| :---: | :---: |
| ![Full Audit UI](docs/images/ui-overview-en.png) | ![Image Forensics UI](docs/images/ui-image-forensics-en.png) |

| Shuffled Multi-Channel Blind Compare & Split-Curtain Loupe |
| :---: |
| ![Blind Compare UI](docs/images/ui-blind-compare-en.png) |

---

## Quick Start

### Option A: Download Standalone Binary (Windows / macOS / Linux — No Node.js Required)

Download the pre-built single-file binary compiled transparently by GitHub Actions from [Releases](https://github.com/leanhngua061201-droid/prism-audit/releases) (verify with `SHA256SUMS.txt`):

| Platform | Binary | Run Command |
| :--- | :--- | :--- |
| **Windows (x64)** | `PrismAudit-win-x64.exe` | Double-click to open the local console |
| **macOS (Apple Silicon)** | `PrismAudit-macos-arm64` | `chmod +x ./PrismAudit-macos-arm64 && ./PrismAudit-macos-arm64` *(if Gatekeeper warns, run `xattr -d com.apple.quarantine ./PrismAudit-macos-arm64`)* |
| **Linux (x64)** | `PrismAudit-linux-x64` | `chmod +x ./PrismAudit-linux-x64 && ./PrismAudit-linux-x64` |

Click `EN / 中文` in the top-right bar anytime to switch UI language.

### Option B: Run or Build from Source (Node.js 24+)

```bash
git clone https://github.com/leanhngua061201-droid/prism-audit.git
cd prism-audit
npm ci

# Strict TypeScript check & full unit test suite (including multi-segment JPEG C2PA crypto tests)
npm run typecheck
npm test

# Launch local console (listens on 127.0.0.1 only)
npm run dev

# Build single-file binary for current OS (win-x64 / macos-arm64 / linux-x64)
npm run pack
```

> Optional local vendor PNG fixture regression: `PRISM_C2PA_FIXTURES_DIR=/path/to/samples npm test`.

---

## Security & Evidence Integrity

- **Loopback-Only Isolation**: listens strictly on `127.0.0.1`, enforces `Host` / `Origin` checks, and authenticates all API/SSE/image endpoints via a per-session random `X-Prism-Token` header.
- **Zero Key Persistence**: API keys exist strictly in single-job closure memory and are scrubbed from all logs, SSE streams, local dossiers, baselines, and exported reports.
- **SSRF Guard**: blocks cloud metadata endpoints (e.g. `169.254.169.254`) and guards private network ranges.
- **Honest Provenance Boundaries**: official C2PA credentials typically certify the vendor/model family (`family-only`) rather than exact sub-model identifiers; PrismAudit explicitly reports this scope without overclaiming.
- See [SECURITY.md](SECURITY.md) for our vulnerability disclosure policy and local threat model.

---

## Attributions & License

- Source code licensed under the [MIT License](LICENSE).
- [src/image/trust-lists.json](src/image/trust-lists.json) is derived from the [C2PA Conformance Program Public Trust Lists](https://github.com/c2pa-org/conformance-public).
- [src/data/one-token-refs.json](src/data/one-token-refs.json) is derived from Tomáš Bruckner, *"One Token Is Enough: Fingerprinting and Verifying Large Language Models from Single-Token Output Distributions"* (`arXiv:2607.10252`, Zenodo `DOI 10.5281/zenodo.21278557`, **CC-BY-4.0**), with normalized reference structure inspired by `ToseaAI/llm-fingerprint-detector` (MIT).
- [tests/fixtures/c2pa_test_ca.jpg](tests/fixtures/c2pa_test_ca.jpg) is sourced from [contentauth/c2pa-rs](https://github.com/contentauth/c2pa-rs) (dual-licensed Apache-2.0 OR MIT).
