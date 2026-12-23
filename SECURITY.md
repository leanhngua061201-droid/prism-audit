# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.2.x   | Yes       |
| < 1.2   | No        |

## Security Architecture & Boundaries

PrismAudit is designed as a **local-only, zero-persistence forensic console**:

- **Loopback-Only Binding**: The local HTTP/SSE server binds strictly to `127.0.0.1` and enforces `Host` and `Origin` header validation to prevent DNS rebinding and cross-site request forgery.
- **Session Token Isolation**: Every process launch generates a random 192-bit `X-Prism-Token` required for all mutating APIs, SSE streams, and raw image vault downloads.
- **RAM-Only Credentials**: Target API keys are kept strictly in single-job closure memory and are never written to disk, `localStorage`, baselines, dossiers, SSE streams, or exported reports.
- **SSRF Guard**: Cloud metadata ranges (such as `169.254.169.254`) are blocked before outbound requests are dispatched.
- **100% Offline C2PA Verification**: Local image inspection and batch folder scans make zero network calls.

## Reporting a Vulnerability

If you discover a security vulnerability (for example: local token bypass, DNS rebinding / SSRF bypass, credential leakage in logs/exports, or a parser crash/DoS in the binary or C2PA verifier):

1. **Please do NOT open a public issue with exploit details or real API keys.**
2. Use GitHub's **Private Vulnerability Reporting** under the repository's **Security → Advisories** tab, or open a minimal contact issue requesting a private channel.
3. Include reproduction steps, affected version, and minimal sanitized test input (never real credentials).

We aim to acknowledge reports within 48 hours and release a patched build promptly once verified.
