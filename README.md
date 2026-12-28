# Pi Workbench

Install Freehand and Sidechat together with [Pi](https://pi.dev/). The terminal runs without a daemon. The [Session Hub](docs/releases.md#select-the-optional-hub) is optional.

## Install

If you already load either extension from a local path, [migrate the existing installation](docs/releases.md#move-from-local-packages) first.

```sh
pi install git:github.com/cunninglab/pi-workbench
```

Open a new Pi terminal. Press **Alt+/** to check for **Sidechat · No tools**. Freehand limits the main model to Bash. Use `pi config` to disable Sidechat if you only need Freehand. [Calltrace](#calltrace) records requests locally by default.

To run the same release on several computers, use this pinned command on each one.

```sh
pi install git:github.com/cunninglab/pi-workbench@v0.1.1
```

Use `pi list` to check the selected source. See [updates and rollback](docs/releases.md#update-or-roll-back-the-terminal) before switching versions.

## Components

| Component | Responsibility |
| --- | --- |
| [Freehand](extensions/freehand) | Pi runs tools and keeps the session journal. Freehand accepts edits, limits the main model to Bash and provides a [confirmed view](docs/freehand.md#local-context-view). |
| [Sidechat](extensions/sidechat) | A terminal panel with its own draft and history. It needs one provider of the confirmed view. It cannot run tools. |
| [Session Hub](apps/session-hub) | An optional loopback server with a [Web client](apps/session-hub/web). It discovers live sessions over Unix sockets, lists archives and can start a headless owner. |

The Hub and Freehand each carry the [live protocol](internal/live-protocol). The Hub also carries a fixed Freehand factory. It does not load terminal or project extensions. See [why the packages share a repository](docs/adr/0001-pi-workbench.md) and the [glossary](GLOSSARY.md).

## Use Sidechat

Press **Alt+/** to open the panel. Type `/btw question` or `/side question` in the main editor to ask immediately. Use `$skill` or a prompt template in the panel. Press **Alt+Enter** to send in the background. **PgUp** and **PgDn** scroll. **Alt+C** copies the full Markdown answer. **Esc** returns to the main editor. **Alt+M** moves a single line into an empty main editor for you to review. It does not send the line.

Each side request sends confirmed evidence to the same physical model. It can include commands, results and permitted images. A missing, ambiguous or unconfirmed view blocks the request. After an accepted main edit, the next question starts fresh. Replies never enter the main session automatically. Save any side drafts or answers before reloading Pi.

## Develop locally

Use Node 22.19 or later and an installed Pi SDK. See the [upgrade checks](docs/freehand.md) for the full Linux test environment. These commands use the development tree. Do not use its paths in a permanent installation.

```sh
npm ci --ignore-scripts
npm test
pi --no-extensions --no-mcp --tools bash -e ./extensions/freehand/src/index.ts -e ./extensions/sidechat/src/index.ts
```

Omit the second `-e` to run Freehand alone. Run `npm run hub` in a separate terminal to open the Web client. Use the printed local URL. Keep that URL private.

Keep the Hub on loopback. `--host` accepts `127.0.0.1`, `localhost` or `::1`. `--port` overrides `SHE_PI_PORT`. For SSH forwarding, run `ssh -L 7420:127.0.0.1:7420 <host>`. For an HTTPS proxy, add `--allow-host` for each external host. Enable `--trust-proxy` only if the proxy preserves Host and overwrites X-Forwarded-Proto. The Hub does not provide external transport.

## Transcript edits (Pi 1.12.0)

Use one live Pi owner per session. Edit its current file between requests, not during compaction,
startup or shutdown. Finish the edit before Bash returns, preferably with a single rename.
Pi reads the file at a request boundary. Two processes writing the same file do **not** merge.
Edits to top-level assistant `usage` have no effect. The original Pi journal owns the receipts.
Preserve provider signature strings when editing. A malformed signature can fail adapter
conversion even when the local JSON is valid. Repair the draft before continuing.
A content edit replaces the working prefix, including responses to the old context that arrived
during editing. Pi estimates the new prefix until it has a measurement for it. Estimates can be wrong.

Freehand commits the working view locally before dispatch. HTTP failure preserves
that edit. A deletion leaves the journal, traces and previously sent requests intact.

If a draft loses tool results, Freehand offers a [bounded repair](docs/repair.md).
The physical model sees a structural preview and may print the validated removal
patch through Bash. Freehand accepts only that exact command in repair mode.
It withholds task history, including new input, until a valid view is ready.
The model can decline. A refusal or an ambiguous edit may need local intervention.

Keep the damaged draft and journal private. While the session is idle, repair the JSON
array at the displayed path. Preserve both sides of any surviving tool pairs. Then continue
in the same session. New inputs since publication are already queued. Never replay a
command just because its result is missing. Do not edit concurrently with a repair.

The draft gate applies to **the model request**, not to installed extensions. Use a physical
model for sensitive edits. Pi gives virtual-model routers the raw history before the public
context hook, even for an invalid edit, and when routing summaries. Trust a router only if it
may see the journal. A router that forwards its input elsewhere is not supported.

From the first request under this version, persistent sessions log a draft cursor, file and
prompt digests and confirmation of the rename. Reopening with an intact draft picks up a
completed Bash edit even if Pi stopped before reading it. If the runtime file is gone on
reopen, only the last committed view and subsequent journal entries are recoverable. Use an empty array to clear
the draft. Do not unlink the file or share its path between sessions.
An unresolved repair requires its corresponding draft. If lost, restore the matching
private copy before reopening. Do not downgrade during repair.

If recovery is blocked, fix file permissions and use `/reload` or reopen the session. If Pi reports
a conflict after interrupted publication, move the unresolved draft aside first. Reapply the
relevant edits to the recovered view. A missing Bash result in a recovered suffix is marked
unknown, not reconstructed. Check the actual effects before considering a retry.

For an invalid saved draft or an orphaned native tool result, open the session first. Replace the **whole**
working view through the point of opening, including any results you want to retain. Only new
entries after open are appended. The extension cannot tell which older rows are on disk.

The Anthropic OAuth adapter spells Pi's single `bash` tool as `Bash` on the wire.
Use one Freehand release per loader. Trust installed terminal plugins
to preserve the Bash loadout, draft checks and outgoing requests. Pi permits a later hook
to change an earlier hook's result.

After a draft edit, use tree navigation without a summary. Pi's branch summarizer reads raw
journal entries, so this extension declines that operation on branches with edited history.

## Calltrace

By default, calltrace stores provider requests, response metadata and context edits in
`~/.local/state/she-pi/traces/<session-id>/`. An explicit extension `runtimeDir` moves
traces to its `traces/` subdirectory. Set `SHE_PI_TRACE_DIR` to override the location
or `SHE_PI_TRACE=0` to disable recording. Images are replaced with hashes and sizes.
Treat traces as sensitive because they retain prompt text and tool output even after edits.
Keep credentials out of those fields. After a partial write the recorder stops appending
until reload or reopen, when it discards the unfinished line. A slow Bridge reader may be
disconnected and must resync from a fresh snapshot. See [I/O behavior](docs/io-evidence.md).
