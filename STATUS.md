# Pi Workbench · local release · 2026-12-27

## Active installation

- Global Pi 1.12.0 now discovers Freehand and Sidechat from separate read-only packages under `~/.local/share/pi-workbench/releases/`. The old checkout link is out of discovery. The existing `pi-info` and `pstack` installs remain in place.
- The enabled user unit `she-pi-hub.service` starts the packaged Session Hub on loopback. Web and the headless Freehand factory ship with it. The factory skips terminal and project extensions but keeps skills and project instructions. The service no longer runs from a checkout.
- [Release and rollback](docs/releases.md) covers the Pi `packages` setting and `hub-release.env`. Verify the selected lock against its versioned SDK. Use an idle new terminal to pick up changed paths. Do not downgrade during repair.
- Keep runtime names, user journals, bridge events and the service ID stable across the repository rename. The [ownership decision](docs/adr/0001-pi-workbench.md) records the licensed Sidechat snapshot and release boundaries.

## Local checks

- Pi 1.11.0 and 1.12.0 passed strict TypeScript, `npm test` (125 tests each), and [packaged CLI and Hub checks](scripts/check-tui.py) with a synthetic loopback model. No physical model was used for these checks.
- Both SDKs exercised old and new terminal owners, missing and duplicate providers, invalid drafts, adopted deletions, empty context, full-width answers and Sidechat rollback. The main wire declared Bash only. Sidechat declared no tools.
- The [recovery matrix](docs/recovery.md) passed 103 scenarios and 351 loopback requests using the old `c821cbc` entry and packaged Freehand. The mutation checks detected all six deliberate changes.
- Independent reviewers exercised the release from separate clones. A disposable systemd unit created a headless owner. The upgraded local service retained all three attached terminals, accepted a new Pi connection and served the authenticated Web client.

## Operating limits

- Use one writer per session, trusted extensions and a physical model. After an edit, navigate the tree without a summary. Keep the Hub on loopback. [Traces](docs/io-evidence.md) can retain text after edits.
- Save side drafts and answers before an idle `/reload`. Wait for the new session indicator after `/new`. Resend only input explicitly rejected during a switch.
- [Repair](docs/repair.md) blocks normal transport on invalid drafts. Preserve ambiguous drafts and journals. Never replay a command because a result is missing. Do not downgrade while repair is unresolved.
- To reverse the first installation, preserve later settings edits. Existing local recovery records are under `~/.local/state/she-pi/rollbacks/`. Do not restore `@zenspc/pi-btw`.
