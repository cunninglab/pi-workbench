# Pi Workbench · local candidate · 2026-12-27

## Cutover is pending

- This branch shares the `she-pi` Git history. It is not a second product repository. The original `main` checkout still supplies the global Freehand link and the installed `she-pi-hub.service` command. Do not move it or merge these directory changes over it yet.
- The live Sidechat entry still selects `769d8ec2796e`. The [source and MIT license](extensions/sidechat) match that release. The research repository keeps its frozen copy.
- Independent review is outstanding. After review and deployment approval, follow [build, cutover and rollback](docs/releases.md). Switch discovery and the unit before renaming the repository. Preserve the Git common directory and all linked worktrees.
- Release paths, not the checkout, select terminal packages and the Hub. The Hub includes Web and its own Freehand factory. It skips terminal and project extensions, but retains skills and project instructions. Keep the SDK pinned to the verified version.

## Local checks

- Pi 1.11.0 and 1.12.0 passed strict TypeScript, `npm test` (125 tests each), and [packaged CLI and Hub checks](scripts/check-tui.py) with a synthetic loopback model. No physical model was used for these checks.
- Both SDKs exercised old and new terminal owners, missing and duplicate providers, invalid drafts, adopted deletions, empty context, full-width answers and Sidechat rollback. The main wire declared Bash only. Sidechat declared no tools.
- The [recovery matrix](docs/recovery.md) passed 103 scenarios and 351 loopback requests using the old `c821cbc` entry and packaged Freehand. The mutation checks detected all six deliberate changes.
- The service template passed `systemd-analyze --user verify`. This is not a service restart or deployment check.

## Operating limits

- Use one writer per session, trusted extensions and a physical model. After an edit, navigate the tree without a summary. Keep the Hub on loopback. [Traces](docs/io-evidence.md) can retain text after edits.
- Save side drafts and answers before an idle `/reload`. Wait for the new session indicator after `/new`. Resend only input explicitly rejected during a switch.
- [Repair](docs/repair.md) blocks normal transport on invalid drafts. Preserve ambiguous drafts and journals. Never replay a command because a result is missing. Do not downgrade while repair is unresolved.
- To reverse the first installation, preserve later settings edits. Existing local recovery records are under `~/.local/state/she-pi/rollbacks/`. Do not restore `@zenspc/pi-btw`.
