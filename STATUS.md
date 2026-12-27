# she-pi · active deployment · 2026-12-27

## Live state

- Approved local rollout. Freehand runtime `80b45ed` on main matches the tested code in `d952545`. Pi 1.12.0 and Node 26.13.1. The global Freehand link still targets this checkout. No push.
- The global UI at `~/.local/share/she-pi/sidechat/dbb7b6273540/index.ts` replaced `@zenspc/pi-btw@0.1.0` in user settings. The old package files remain inactive for recovery. Other settings and plugins were preserved.
- Open with Alt+/ and wait for the “无工具” title. Every side question sends confirmed evidence including Bash results and allowed images to the same physical model. The side has no tools or automatic write-back. No plugin byte or question cap. [Usage and limits](../harness-research/bridge/theory/sidechat/README.md).
- Restarted the idle Hub once. Five Freehand sources read, 127.0.0.1:7420 only, authenticated 200 and anonymous 401. All 23 existing IDs and both attached terminal processes and sockets survived. No keys sent to existing terminals.
- Pre-rollout Pi processes may still use the old BTW, which can transmit deleted Freehand text. Use a new Pi process or manually type /reload while idle in an empty main editor. Check the new title before entering side text. The aliases /btw and /side now open a draft.

## Release checks and recovery

- Base passed 100 tests. Updated main passed strict TypeScript, 101 tests and real CLI checks. [Candidate and deployment evidence](../harness-research/bridge/theory/sidechat/VERIFY.md) covers both supported releases in isolation. An independent Pi 1.12.0 PTY inherited a full 108,033-byte synthetic fact during simultaneous streams. No deleted fact or side-to-main leak. Main declared only Bash.
- Verified the installed paths with normal discovery in disposable homes. Loopback model checks covered the default model format, image controls, real Bash output, edit, delete, compaction, tree, reload and session changes. No real provider or human preference test. The first editor-swap check omitted its fixture. Restoring the test fixture fixed the check without changing the release.
- Private backup, bundle, settings, logs and `rollback.md` in `~/.local/state/she-pi/rollbacks/sidechat-20261227-dbb7b6273540/`. Backup branch `backup/sidechat-20261227-93824f8`. Tested the restore in a separate clone and settings copy. Preserve later changes. Restoring the old package also restores the privacy issue.

## Previous Freehand rollout · 2026-12-26

- Local main fast-forwarded from `9bbd62f` to `52ef073`. Its runtime matches `d431f63`. The global extension still links to this checkout. Unmodified Pi 1.12.0, Node 26.13.1. Local deployment only.
- Restarted she-pi-hub.service once after verification. The new process read all five extension sources and listened only on 127.0.0.1:7420. Authenticated sessions returned 200, unauthenticated 401. All 19 previous IDs and the attached TUI process and socket survived the restart.
- New Pi sessions, the Hub and the previously attached TUI use the release. After the original turn finished, a verified idle /reload displayed success and read all five sources. The PID and session ID stayed the same, the socket was replaced, and journal and draft hashes matched immediately before and after the successful reload.
- Operational incident. Herdr send wrapped /reload as a user message. The extra turn ran four read-only Bash commands and finished before the stop key arrived. Pi reported $0.41042 in usage. No history was erased. For a Pi slash command, use literal keys in an empty editor and verify the built-in completion before Enter. See confirmed.log and rollback.md in the private rollout directory.

### Earlier checks and recovery

- [Acceptance and upgrade checks](docs/freehand.md). Candidate and local main each passed strict TypeScript 5.9.3, 100 tests and real CLI checks with Pi 1.12.0. The candidate also passed on Pi 1.11.0. [Recovery matrix](docs/recovery.md) passed 76 cases and 240 requests. Independent review and loopback SSE probes passed.
- After restart, global auto-discovery used only Bash and retained both results after a self-edit. A separate temporary TUI, loopback provider and Chromium exercised production Web, Hub, SSE, Bridge, Bash, pending edits and idle reload. One side effect, one paired result, deleted text absent. Removed the fixture. No external model call was required.
- Local backup branch `backup/freehand-20261226-9bbd62f`. Private bundle, file snapshot, checksums, rollback instructions and rollout logs in `~/.local/state/she-pi/rollbacks/freehand-52ef073/`. A separate restore recreated the original tree. On the old checkout one Chromium scroll check measured 31 ms against a 30 ms limit. The unchanged rerun passed all 68 tests. Preserve subsequent work before rollback. Never overwrite live sessions with the backup automatically.
- [Performance](docs/bench-pi.md) is mixed. First long traces and large-history medians improved. Image and large tool output medians increased in both final comparisons. Earlier raw evidence is in `../harness-research/.audit/freehand26/README.md`.

## Operating limits

- One writer, one Freehand release per loader, physical models and trusted plugins. Only reload while idle. After edits, navigate trees without a summary. Virtual routers and other plugins can read raw history.
- Invalid drafts stop transmission. For an orphaned native result or invalid saved view, check actual effects and replace the whole view through session open. Never assume a missing Bash result means the command failed.
- [Bridge and calltrace](docs/io-evidence.md) are optional. Reconnect for a fresh snapshot. Traces retain sensitive text even after edits. Keep Bash as the only model tool and bind the Hub exclusively to loopback.
- Run `npm test` before touching the live service. Further restarts and pushes require authorization. Cross-project research belongs in harness-research and multi-topic agent work in she.
