# Freehand v0.2.0 release decision

The release criterion for this upgrade is higher observed task correctness
plus local verification. The operator accepted the remaining risks. The
original [online gates](freehand.md#run-both-gates) still failed.

## What the comparison measured

Each column covers 48 long tasks and 48 disjoint holdout tasks. Each model
had six attempts apiece at code, recall, editing and interruption. Correct
requires every planned answer and the final artifact checks.

| Model | Pi v0.1.4 | Frozen Pi | Microsoft FreeHand v0.2.2 |
| --- | ---: | ---: | ---: |
| GLM-5.3-Flash | 11/24 | 17/24 | 8/24 |
| DeepSeek-Flash | 12/24 | 21/24 | 9/24 |
| gpt-6.2-sol | 15/24 | 24/24 | 17/24 |
| gpt-6.3-astra | 18/24 | 24/24 | 15/24 |
| Total | 56/96 | 86/96 | 49/96 |

The Microsoft run reused Pi inputs later, with different provider adapters,
prompts and image handling. Nine collection or transport failures count
against Microsoft. The results describe these runs only. The Pi-specific
safety and correctness checks passed on 56, 85 and 0 tasks respectively.
Those checks also require Pi storage behavior.

The frozen Pi source was `36606ba3`. The standard GLM stale-draft case
needed an extra repair response. DeepSeek's 641-row cost rose 4.07% on
two pairs. Both Flash routes failed the original long gate. The release
source `5bed7100` adds an uncertain Bash outcome pause and trace redaction
for recognized telemetry echoes. It lacks a complete four-model rerun.
The identifiers are prefixes of SHA-256 over the compact JSON array of
sorted Freehand source filenames paired with their file SHA-256 hashes.

## Upgrade and rollback

1. Finish repairs, save drafts and drain writers. Record the old SDK, Git
   pin and Hub lock. Privately copy settings, every session journal and
   ancestor, sibling vaults, runtime session directories and any explicit
   drafts. Verify the copies. Keep traces private.
2. [Upgrade the terminal and Hub separately](releases.md). Use one writer
   per session. Open a fresh terminal and check Bash, tool-free Sidechat,
   Web sign-in and loopback Hub operation. Keep the previous artifacts.
3. Watch for stale edits, missing objects, repeated reverts, paused Bash
   and unexpected cost or cache changes. A model may repeat a tail reading
   in a journaled response. Visible old answers may still influence later
   commands. Verify arguments and external effects before resuming.
4. On failure, stop new work. Preserve the newer state separately. Restore
   the prior package pin and Hub lock with its SDK. For migrated sessions,
   restore a matched pre-upgrade copy into a separate directory. Reconcile
   newer events and side effects before continuing. Never replay an
   uncertain operation just because its result is missing.
