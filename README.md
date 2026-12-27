# Pi Workbench

Freehand and Sidechat run in Pi. The optional Session Hub includes the Web client. [Compatibility and upgrade checks](docs/freehand.md) cover Pi 1.11.0 and 1.12.0.

## Components

1. **Agent Runtime (`extensions/freehand`)**: Runs inside standard `pi` (fullscreen TUI or headless). Enforces `bash` as the sole model-declared tool, exposes an editable `{transcript_path}` JSON file with schema validation and Prompt Cache prefix preservation, supports image attachments (both human upload and model-inserted local paths), and publishes a local Unix domain socket bridge (`$XDG_RUNTIME_DIR/she-pi/live/<id>.sock`). Works 100% standalone without any daemon.
2. **Optional Session Hub (`apps/session-hub`)**: Local daemon binding to `127.0.0.1` by default. Discovers live TUI sessions via Unix sockets, indexes `~/.pi/agent/sessions/` history, spawns headless Pi sessions on demand, and serves an authenticated HTTP + SSE API (`Last-Event-ID` resume, bearer/cookie token, `Host`/`Origin` CSRF and DNS-rebinding guards).
3. **Network Transport (External, User's Choice)**: No built-in VPN or relay server. Use direct loopback locally, `ssh -L` for any remote VPS, Tailscale Serve / WireGuard for multi-device desktop + mobile access, or Caddy / Cloudflare Access behind your own domain.
4. **Responsive Web/PWA Client (`apps/session-hub/web`)**: Self-contained static UI served by the Hub. Adapts across desktop (3-pane) and mobile (single-column drawer + touch composer + photo picker). Uses sealed-block incremental Markdown and collapsed fixed-row virtualized tool cards for smooth 10,000+ line reading at 0 ms local scroll RTT.
5. **Sidechat (`extensions/sidechat`)**: Press Alt+/ or enter `/btw question` in a terminal. It sends confirmed main context to the same physical model without tools or automatic write-back.

## Deployment modes

| Scenario | How to Connect |
| :--- | :--- |
| Terminal-only user | Run `pi` with one installed Freehand release, or explicitly load this checkout with `pi --no-extensions --tools bash -e extensions/freehand/src/index.ts` (no daemon). |
| Local laptop browser | Start `npm run hub`, open printed `http://127.0.0.1:7420/?token=...`. |
| SSH-only remote VPS | Start `npm run hub` on VPS, run `ssh -L 7420:127.0.0.1:7420 <host>`, open locally. |
| Multi-device (Desktop + Phone) | Run `npm run hub -- --allow-host laptop.example.ts.net --trust-proxy` behind an HTTPS proxy that preserves Host and overwrites X-Forwarded-Proto. Keep the Hub bound to loopback. |

Use `--host` and `--port` to override `SHE_PI_HOST` and `SHE_PI_PORT`. Use `127.0.0.1`, `localhost` or `::1` only. Repeat `--allow-host` to add to comma-separated `SHE_PI_ALLOW_HOSTS`. Each browser origin must match the request host and port. Enable `--trust-proxy` or `SHE_PI_TRUST_PROXY=1` only when the proxy controls the forwarded protocol header.

Pi exposes installed skills through `/skill:<name>`. For example, invoke the pstack why skill with `/skill:why PROBE` in Pi.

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
Use one Freehand release per loader. The Hub starts headless sessions with its own Freehand factory. It does not load terminal or project extensions. Skills and project instructions still apply. Trust installed terminal plugins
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
