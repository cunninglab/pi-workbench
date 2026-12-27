# she-pi · isolated maintenance candidate · 2026-12-26

- Worktree `she-pi-next`, branch `work/freehand-contracts`. Production stays on `main` with extension source 8481c46 and Pi 1.12.0. No deployment, push, global install change or service restart.
- [Acceptance contract](docs/freehand.md). Runtime candidate 573c9ed passed the 91-test gate with TypeScript 5.9.3, Chromium and the real bundled CLI on Pi 1.11.0 and 1.12.0. Final state tests, review, [crash matrix](docs/recovery.md) and [benchmark](docs/bench-pi.md) reruns in progress.
- Single writer and physical model. Keep one Freehand version per loader. Use idle reload. When recovery reports an unpaired native result or invalid saved draft, inspect disk effects and replace the whole working view through open. Never assume Bash did not execute.
- [Bridge and calltrace](docs/io-evidence.md) remain optional. Snapshots cover sealed history. Treat trace text as sensitive. Use tree navigation without summaries after editing.
- Keep the model surface Bash-only and the Hub loopback-only. This checkout is for maintenance. Cross-project research belongs in harness-research and multi-topic agent work belongs in she.
