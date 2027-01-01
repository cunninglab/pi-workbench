# Pi Workbench · 2027-01-01

## Freehand v0.2.0

- The [release decision](docs/freehand-release.md) accepts the remaining risks based on long-task correctness and requires local release checks. The frozen Pi source scored 86/96 vs 56/96 on v0.1.4 and 49/96 in the later Microsoft run. The original online safety and cost gates failed.
- Freehand `5bed7100` adds two changes since the online comparison. It pauses Bash on uncertain outcomes and redacts recognizable telemetry quotes in traces. Complete online results apply only to the frozen source `36606ba3`.
- [Storage and migration](docs/freehand.md#ledger-work-file-and-refvault) use Pi's journal, a revisioned work file and RefVault. Retain `base_rev`. Edit only `messages`. Use one writer and back up the complete session before upgrading.
- [Recovery](docs/recovery.md) covers process cuts and SDK upgrades. Check external actions before acknowledging an interrupted Bash operation. Visible answers can retain obsolete information. Quoted readings can persist in the journal.
- Keep main Bash only, Sidechat tool-free and the Hub on loopback. Calltrace must redact inline images. Never log credentials.
- [Release checks](docs/releases.md) cover both supported SDKs, the CLI, Web and headless Hub. Pin the terminal to `git:github.com/cunninglab/pi-workbench@v0.2.0`. Select the separate Hub lock explicitly. Drain work before an authorized restart.
