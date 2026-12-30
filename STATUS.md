# Pi Workbench · Freehand · 2026-12-29

## Terminal v0.1.4

- Missing or unreadable `image_file` entries in `transcript.json` now raise `DraftError` diagnostics instead of aborting with a generic transcript error, and degrade cleanly when paired with missing tool results.
- Without Bash, Freehand omits transcript self-editing and `image_file` instructions from its system prompt (and omits tool-loop wording when no tools are active), while still accepting external `transcript.json` edits.

## Terminal v0.1.3

- Sessions with Bash keep only Bash. Without Bash, Freehand keeps only active read-only tools (`read`, `grep`, `find`, `ls`)—e.g. `pi -p --no-session --tools read,grep,find,ls` or a subset; native Anthropic OAuth preserves all four (`Read`, `Grep`, `find`, `ls`). Use `--no-tools` for text only. See [delegation](docs/freehand.md#delegation-through-bash).
- On quit, Freehand removes its own unchanged default working draft for sessions without a journal. [Review the limits](docs/freehand.md#delegation-through-bash) before sending sensitive data.
- Freehand now shows the [usage line](docs/freehand.md#model-visible-usage) when the last input is an extension message, including the reminder after repair. Diagnostics and saved drafts still omit the line.
- [Bash permissions](docs/freehand.md#delegation-through-bash) are unchanged. A policy that runs before Freehand must both activate and select Bash to restore it after a text-only turn.

## Terminal v0.1.2

- [Delegation through Bash](docs/freehand.md#delegation-through-bash) uses foreground Pi CLI workers. Freehand adds only `pi -p` to the Bash description, not a delegation prompt. It preserves other extensions' sections and needs no workflow plugin.
- Freehand does not enable a disabled Bash. The model decides when to split work. Review requirements belong to tasks and workflows, not the global prompt. Freehand does not enforce model identity, family, permissions or cost across processes.
- `check:pi` verifies the hint and a separate no-tool worker with a JSONL receipt on loopback. The separately installed Hub is unchanged.

## Freehand metering in v0.1.1

- The [model-visible meter](docs/freehand.md#model-visible-usage) counts successful replies since start or reload. Input includes cache reads and writes. Hits are a subset of input.
- Missing usage and missing prices have separate indicators. `unknown` means no usable reading. `partial` marks a subtotal with gaps. `est` marks a cost that includes a catalog estimate.
- The terminal upgrade leaves the separate Hub service, Pi journal, and compaction policy unchanged.

## Terminal release

- Install both extensions with `pi install git:github.com/cunninglab/pi-workbench`. Use `@v0.1.4` to select the same release across machines. Use `pi list` to check the active source.
- The [root manifest](package.json) selects only Freehand and Sidechat. [Upgrade and roll back](docs/releases.md) the pair together. Use `pi config` to disable Sidechat. Personal settings stay outside this repository.
- [Migrate earlier installs](docs/releases.md#move-from-local-packages) before loading the Git package. Never select both the old local paths and the Git package. Keep the previous read-only artifacts for rollback.
- The optional `she-pi-hub.service` stays on loopback with its own local release, Web client and Freehand factory. Terminal updates do not switch the service or its SDK. See the [ownership decision](docs/adr/0001-pi-workbench.md).

## Verification

- Run `npm run check:pi` with each [supported SDK](docs/freehand.md#upgrade-procedure). The package test adds an unrelated extension and checks that Pi loads exactly the two declared entries. The [CLI checks](scripts/check-tui.py) use a synthetic loopback provider.
- On a fresh install confirm the main model receives only Bash. Sidechat must have no tools. The [recovery matrix](docs/recovery.md) covers runtime, journal and SDK changes.

## Operating limits

- Use one writer per session, trusted extensions and a physical model. After an edit, navigate the tree without a summary. [Traces](docs/io-evidence.md) can retain text after edits.
- Save side drafts and answers before an idle `/reload`. Wait for the new session indicator after `/new`. Resend only input explicitly rejected during a switch.
- [Repair](docs/repair.md) blocks normal transport on invalid drafts. Preserve ambiguous drafts and journals. Never replay a command because a result is missing. Do not downgrade while repair is unresolved.
- Keep private rollback records under `~/.local/state/she-pi/rollbacks/`. Preserve later settings edits. Do not restore `@zenspc/pi-btw`.
