# she-pi — Status (O(1) Live Snapshot)

> Overwrite in place at milestone boundaries (≤ 50 lines). Git history holds commit logs.

## Isolated candidate · work/freehand-contracts

- [Acceptance contract](docs/freehand.md). Base 9bbd62f passed 68 tests in a temporary home and strict TS 5.9.3 against the installed Pi 1.12.0 SDK. npm latest is 1.12.0. Also testing 1.11.0.
- This worktree is not deployed. No service action or push authorized.

## 1. Active deployment · 2026-12-26

- The global extension and loopback Hub use the reviewed code from [`8481c46`](https://github.com/cunninglab/she-pi/commit/8481c464f32a068cbcd8c97de6086601e3d63512) on `main`. The host runs unmodified Pi 1.12.0 and Node 26.13.1.
- [Transcript edits](README.md#transcript-edits-pi-1120): only Pi owns usage and cost. Edits to assistant `usage` alone do not affect the budget. Changing content invalidates old measurements, including the reply that requested the edit. Reuse requires the same response, prompt and model.
- Invalid edits stop locally. Do not send the old text or retry Bash on an unknown result. Use one writer per session. Draft deletion does not erase journals or traces. Installed extensions, including virtual routers, can read raw history before the draft check.
- After editing, navigate trees **without a branch summary**. Native branch summaries read raw history. Ordinary edited-context compaction and overflow recovery still work at supported boundaries.
- New Pi sessions pick up the fix. For a TUI opened before deployment, finish the turn and use `/reload` while idle. The attached streaming TUI was not restarted. Recovery of an unconsumed edit starts at the first checkpoint under this version.
- The earlier core experiment (`d26c46d`) remains in history. Its verification checkout is pinned to that commit. The unmerged path experiment `research/pi-constraints` stays separate.

## 2. Shipped Capabilities
- **Pi extension (`packages/pi-freehand-ext`)**: Strict `bash`-only tool surface, editable transcript JSON with schema validation & cache preservation, image attachments, Unix-socket live bridge, opt-out `calltrace` black-box recorder (`SHE_PI_TRACE=0` to disable).
- **Session Hub & Web/PWA (`packages/hub`, `packages/web`)**: Authenticated loopback HTTP + SSE (`Last-Event-ID`), `Host`/`Origin` CSRF guards, desktop 3-pane & mobile virtualized UI.
- **Resolved decision**: [Issue 001](issues/001-ablation-pstack-tools.md) closed — empirical ablation confirmed strict `bash`-only dominates exposing 6 `pstack` model tools.

## 3. Relationship to Flagship `cunninglab/she`
- `she-pi` is the **current live single-stream Pi hub** on this host.
- Next-generation multi-topic portable Personal Agent development (CoW `overlayfs` sub-agents, persistent PTY takeover, broker approvals, zero-dep core) lives in `../she` (`cunninglab/she`, `main`).

## 4. Operational Guardrails
- **LIVE SERVICE**: `she-pi-hub.service` runs from the main checkout of this repository. Never edit runtime files casually or restart the service without verifying `npm test` and user consent.

## 5. Release evidence

- Reproduced the crash at `e41081a`. A separate read-only Pi session (GPT-6.2 Sol) reviewed the full diff to `8481c464f32a068cbcd8c97de6086601e3d63512` and approved single-writer, physical-model deployment. The reviewed tree `d21cc55f6522723be3f2710ed31a9ee8a5963b77` matched local `main` at activation.
- Before the approval: 12 change requests and one timeout, not counted as a pass. The reviewer inspected source and logs. The implementer ran tests separately. Private local evidence: `../harness-research/.audit/usage-ship/{verdict-N,gate-N,gate-main,decisions.tsv}`.
- Candidate and main each passed 68 tests (including real Pi, Hub and Chromium), strict TypeScript 5.9.3 and 14 local Responses sessions. An offline incident reconstruction reached payload construction with all three results once and no transport.
- With automatic global discovery, the third request to a loopback provider contained the edited text and one result per call. Bash was the sole tool. A separate, isolated SDK session upgraded from the old sources using `reload()` without changing the draft or journal during reload. No live model was used for the fault injection.
- After a single Hub restart, verified source reads, `127.0.0.1:7420` only, authenticated HTTP 200, the same 10 sessions and the same attached TUI socket. The global model catalog contained no virtual routers.
