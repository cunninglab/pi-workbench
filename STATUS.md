# she-pi — Status (O(1) Live Snapshot)

> Overwrite in place at milestone boundaries (≤ 50 lines). Git history holds commit logs.

## 1. Isolated maintenance candidate

- The live service still runs from the separate main checkout at b542687. This worktree is for local verification only.
- Pi 1.12.0, Node 26.13.1 and TypeScript 5.9.3 verified. Bash remains the sole model tool. Skill loading and cache keys keep their defaults.
- The telemetry line reports the last successful request's input and the current window separately. It does not estimate the upcoming request.
- With no new user message after a transcript edit, compaction can retain a complete assistant suffix. Unsafe boundaries still cancel. Original user messages stay in the journal. Retry context may only contain a summary of edited instructions.
- Recommended branch `research/pi-core` at code commit `62a605e`. Strict type check clean. All 28 tests passed, including Pi loopback overflow and Chromium.
- The transcript path remains in its original position. The separate prefix experiment did not show cross-session cache reuse.

## 2. Shipped Capabilities
- **Pi extension (`packages/pi-freehand-ext`)**: Strict `bash`-only tool surface, editable transcript JSON with schema validation & cache preservation, image attachments, Unix-socket live bridge, opt-out `calltrace` black-box recorder (`SHE_PI_TRACE=0` to disable).
- **Session Hub & Web/PWA (`packages/hub`, `packages/web`)**: Authenticated loopback HTTP + SSE (`Last-Event-ID`), `Host`/`Origin` CSRF guards, desktop 3-pane & mobile virtualized UI.
- **Resolved decision**: [Issue 001](issues/001-ablation-pstack-tools.md) closed — empirical ablation confirmed strict `bash`-only dominates exposing 6 `pstack` model tools.

## 3. Relationship to Flagship `cunninglab/she`
- `she-pi` is the **current live single-stream Pi hub** on this host.
- Next-generation multi-topic portable Personal Agent development (CoW `overlayfs` sub-agents, persistent PTY takeover, broker approvals, zero-dep core) lives in `../she` (`cunninglab/she`, `main`).

## 4. Operational Guardrails
- **LIVE SERVICE**: `she-pi-hub.service` runs from the main checkout outside this worktree. Never edit runtime files casually or restart the service without verifying `npm test` and user consent.

## 5. Next Priority
- Maintain stability while `cunninglab/she` completes Safari sanity check and macOS portability; only apply targeted bug/security fixes here.
