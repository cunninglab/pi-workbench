# she-pi · isolated maintenance candidate · 2026-12-26

- Worktree `she-pi-next`, branch `work/freehand-contracts`, base `9bbd62f`. Live main stays on production sources `8481c46` with unmodified Pi 1.12.0. No global install change, deployment, push or service restart.
- [Acceptance and upgrade checks](docs/freehand.md). Candidate runtime `d431f63` passed 100 tests per SDK, strict TypeScript 5.9.3, Chromium and real bundled CLI checks on Pi 1.11.0 and 1.12.0. The [recovery matrix](docs/recovery.md) passed 76 cases with 240 HTTP requests. Independent review and local SSE checks passed. Final [timing](docs/bench-pi.md) in progress.
- One writer and a physical model. Trust all installed plugins. Use one Freehand version per loader and reload only while idle. Tree summaries read raw history. Navigate without summaries after editing.
- Invalid edits block transport. If a native result is unpaired or the saved view is invalid, inspect Bash effects and replace the whole view through session open. Never assume an unrecorded action failed. Preserve the journal, draft and traces together before rollback.
- [Bridge and calltrace](docs/io-evidence.md) are optional. A disconnected reader needs a fresh snapshot. Treat trace text as sensitive. Keep the model surface Bash-only and the Hub loopback-only.
- Use `npm test` before touching the live service. Deployment, push and restart need authorization. Cross-project research belongs in harness-research and multi-topic agent work in she.
