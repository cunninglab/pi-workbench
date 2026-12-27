# she-pi · maintenance and local deployment · 2026-12-27

## Freehand · 058bb35

- Global Pi 1.12.0 on Node 26.13.1 loads Freehand from the local main checkout. A fresh Pi process read all five extension files and Sidechat 3220f74b71c7. The Freehand upgrade left the Hub, existing terminals and settings unchanged. Older processes may still have the previous version.
- Start a new Pi or use the built-in `/reload` while idle with an empty editor. Wait for the new session indicator after `/new`. Resend input explicitly rejected during the switch.
- [Repair contract and incident analysis](docs/repair.md). An edit retained three tool calls without their results. On private copies, removing only the unmatched calls preserved six pending messages across reopen. The original session was left intact.
- Normal requests stop on invalid working memory. An isolated structural diagnostic lets the model approve a checked removal through Bash. Three diagnostic turns are allowed per run. Preserve ambiguous drafts for local repair. Never replay a command because its result is missing or downgrade during an unresolved repair.

## Sidechat · 3220f74b71c7

- The separately installed Sidechat replaces dbb7b6273540. Alt+/ opens the bottom editor. `/btw` with a question submits immediately. Alt+Enter sends in the background and Alt+C copies Markdown. Verify the “无工具” title before asking a side question.
- Each question shares confirmed Freehand evidence, including permitted images and Bash results, with the same physical model. Sidechat has no tools or automatic write-back. Older BTW processes can expose deleted text. Do not restore the old @zenspc package.
- The Sidechat release passed 101 tests and isolated checks for discovery, skills, Bash evidence and main-session isolation. The separate research checkout contains usage and verification notes under `bridge/theory/sidechat-next/`.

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
