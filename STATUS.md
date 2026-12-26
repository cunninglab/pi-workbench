# she-pi — Status (O(1) Live Snapshot)

> Overwrite in place at milestone boundaries (≤ 50 lines). Git history holds commit logs.

## 1. Baseline
- **Role**: Live single-stream Pi (`1.10.0`) daily Agent Harness & local Session Hub (`cunninglab/she-pi`).
- **Lifecycle**: **Live / Maintenance** — currently serving production personal usage via `systemd --user` unit `she-pi-hub.service` (`127.0.0.1:7420` + Tailscale Serve `https://ai.tailf29936.ts.net`).
- **Branch**: `main @ 65eb13f` (`npm test` passing).

## 2. Shipped Capabilities
- **Pi extension (`packages/pi-freehand-ext`)**: Strict `bash`-only tool surface, editable transcript JSON with schema validation & cache preservation, image attachments, Unix-socket live bridge, opt-out `calltrace` black-box recorder (`SHE_PI_TRACE=0` to disable).
- **Session Hub & Web/PWA (`packages/hub`, `packages/web`)**: Authenticated loopback HTTP + SSE (`Last-Event-ID`), `Host`/`Origin` CSRF guards, desktop 3-pane & mobile virtualized UI.
- **Resolved decision**: [Issue 001](issues/001-ablation-pstack-tools.md) closed — empirical ablation confirmed strict `bash`-only dominates exposing 6 `pstack` model tools.

## 3. Relationship to Flagship `cunninglab/she`
- `she-pi` is the **current live single-stream Pi hub** on this host.
- Next-generation multi-topic portable Personal Agent development (CoW `overlayfs` sub-agents, persistent PTY takeover, broker approvals, zero-dep core) lives in `../she` (`cunninglab/she`, `main`).

## 4. Operational Guardrails
- **LIVE SERVICE**: `she-pi-hub.service` runs directly out of this directory. Never edit runtime files casually or restart the service without verifying `npm test` and user consent.

## 5. Next Priority
- Maintain stability while `cunninglab/she` completes Safari sanity check and macOS portability; only apply targeted bug/security fixes here.
