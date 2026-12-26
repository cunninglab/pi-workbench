# she-pi — Status (O(1) Live Snapshot)

> Overwrite in place at milestone boundaries (≤ 50 lines). Git history holds commit logs.

## 1. Active deployment

- Local main includes `research/pi-core` at `d26c46d` on 2026-12-26. The global Pi extension links to this checkout. The Hub uses the same sources on loopback.
- Pi 1.12.0 and Node 26.13.1. All 28 tests passed before and after the fast-forward. The same code passed strict TypeScript 5.9.3 checks.
- The telemetry line reports the last successful request's input and the current model window separately. The first observation after startup or reload has no previous usage.
- Compaction can retain a complete assistant suffix after a transcript edit without waiting for a new user message. Unsafe boundaries cancel. The journal retains user messages. The retry can see only a summary of edited instructions.
- Reload verified in the existing TUI and restarted Hub. A fresh global Pi process using a loopback provider reported 3,471 prior input tokens including 1,459 cache reads and exposed only Bash.
- Default skills, provider cache keys and transcript path placement stay unchanged. The separate prefix experiment remains unmerged.

## 2. Shipped Capabilities
- **Pi extension (`packages/pi-freehand-ext`)**: Strict `bash`-only tool surface, editable transcript JSON with schema validation & cache preservation, image attachments, Unix-socket live bridge, opt-out `calltrace` black-box recorder (`SHE_PI_TRACE=0` to disable).
- **Session Hub & Web/PWA (`packages/hub`, `packages/web`)**: Authenticated loopback HTTP + SSE (`Last-Event-ID`), `Host`/`Origin` CSRF guards, desktop 3-pane & mobile virtualized UI.
- **Resolved decision**: [Issue 001](issues/001-ablation-pstack-tools.md) closed — empirical ablation confirmed strict `bash`-only dominates exposing 6 `pstack` model tools.

## 3. Relationship to Flagship `cunninglab/she`
- `she-pi` is the **current live single-stream Pi hub** on this host.
- Next-generation multi-topic portable Personal Agent development (CoW `overlayfs` sub-agents, persistent PTY takeover, broker approvals, zero-dep core) lives in `../she` (`cunninglab/she`, `main`).

## 4. Operational Guardrails
- **LIVE SERVICE**: `she-pi-hub.service` runs from the main checkout of this repository. Never edit runtime files casually or restart the service without verifying `npm test` and user consent.

## 5. Maintenance candidate
- `fix/context-usage`: isolate work-draft receipts from Pi estimates. Original failure reproduced at `e41081a`. Independent review and global activation still pending. No changes to the Hub protocol or tool surface.
