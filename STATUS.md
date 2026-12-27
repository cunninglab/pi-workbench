# Pi Workbench · migration in progress · 2026-12-27

- This is a candidate, not the live `she-pi` checkout. Do not merge the directory moves until both live entry points are independent of the old paths.
- This tree owns Freehand, the licensed Sidechat snapshot and Session Hub with Web. Keep the original session paths, event names and repair markers.

- Build a read-only candidate with `npm run -s release -- build STORE SDK_ENTRY`. Verify its lock before selecting the packages. The Hub now skips terminal extensions.

## Previous installation · Freehand 058bb35

- Global Pi 1.12.0 on Node 26.13.1 loads Freehand from the local main checkout. A fresh Pi process read all five extension files during the Freehand upgrade. That upgrade left the Hub, existing terminals and settings unchanged. Older processes may still have the previous version.
- Start a new Pi or use the built-in `/reload` while idle with an empty editor. Wait for the new session indicator after `/new`. Resend input explicitly rejected during the switch.
- [Repair contract and incident analysis](docs/repair.md). An edit retained three tool calls without their results. On private copies, removing only the unmatched calls preserved six pending messages across reopen. The original session was left intact.
- Normal requests stop on invalid working memory. An isolated structural diagnostic lets the model approve a checked removal through Bash. Three diagnostic turns are allowed per run. Preserve ambiguous drafts for local repair. Never replay a command because its result is missing or downgrade during an unresolved repair.

## Sidechat · 769d8ec2796e

- The global entry now points to 769d8ec2796e. Questions and answers use the terminal width with one column of padding per side. Fixed UI text is English. Look for “Sidechat · No tools” in a new Pi process. Save any side drafts and answers before reloading an existing process.
- Alt+/ opens the bottom editor. `/btw` with a question submits immediately. Alt+Enter sends in the background. PgUp/PgDn scroll and Alt+C copies the full Markdown reply.
- Each question shares confirmed Freehand evidence, including permitted images and Bash results, with the same physical model. Sidechat has no tools or automatic write-back. Older BTW processes can expose deleted text. Do not restore the old @zenspc package.
- Verified 121 repository tests, Pi 1.11.0 and 1.12.0 at nine widths, post-repair compaction, two fresh projects and isolated model requests. Only the Sidechat path changed. The prior version 3220f74b71c7 remains available for rollback. See `../harness-research/bridge/theory/sidechat-wide/README.md`.

## Evidence and recovery

- [Upgrade checks](docs/freehand.md) passed on Pi 1.11.0 and 1.12.0 with strict TypeScript, 121 tests per SDK and real CLI checks in PTY and print modes. The installed link passed three SDK scenarios and six CLI requests with Sidechat loaded for the CLI checks.
- [Crash and upgrade matrix](docs/recovery.md) passed 103 scenarios and 351 loopback requests, including forward upgrades. Six deliberate mutations were detected. Seeded runs checked 1,200 transitions. An earlier Chromium scroll threshold miss is documented.
- [Physical model trials](scripts/repair-loop/README.md) used synthetic data. On the deployed code, 0/3 completed with persistent permission alone, 2/3 with a persistent goal and 2/3 with a goal and counter access. These permissions were confined to the experiments. The model can decline.
- [Performance](docs/repair-performance.md) was mixed. Large Bash output timings changed direction across runs. No general speedup was established.
- Local recovery records are under `~/.local/state/she-pi/rollbacks/`. Match the release and verify checksums before reverting. Freehand rollback was rehearsed in a separate clone. Sidechat rollback changes just the configured path. Preserve later edits, working drafts and journals.

## Operating limits

- Keep one writer per session, trusted plugins, physical models and Bash as the sole model tool. Virtual routers can read raw history. After edits, navigate the tree without a summary.
- Keep the Hub on loopback. [Traces](docs/io-evidence.md) can retain sensitive text after edits. Run `npm test` before touching the live service. Restarts and pushes require authorization.
- Multi-topic agent work belongs in `she` and cross-project experiments in `harness-research`.
