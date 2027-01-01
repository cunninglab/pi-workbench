# Freehand acceptance contract · 2027-01-01

The [repair contract](repair.md) supersedes the earlier blanket stop on malformed
disk drafts. It keeps normal transport blocked and permits an isolated structural
diagnostic on a trusted physical model. Additional tests cover the approval path.

The [release comparison](freehand-release.md) used the actual installed
v0.1.4 checkout at `d061f909`. Test against real Pi with one
writer, local physical models, an isolated home, synthetic sessions and no
service. A smaller implementation that loses any of these properties fails.

* Pi owns the conversation tree, tool execution, durable messages, receipts,
  provider conversion and summary generation. Freehand owns a replaceable
  working prefix, the tool restrictions, a prompt and per-run decorations.
  The terminal works without the Hub. The bridge and recorder observe it.
* Start or reload binds one owner, restores the active branch and reconciles
  disk before a send. A request consumes the last published file plus only
  subsequent native messages. A validated edit stays pending until a
  successful reply. Local publication and provider acceptance have separate receipts.
  A missing file on reopen can restore only journaled content. A conflict,
  incomplete initialization or invalid input must stop normal task transport.
* Preserve accepted deletions and new input through resume and compaction,
  including equal timestamps and interrupted Bash. Never infer execution from
  an absent result. A known result is paired once. No automatic replay.
  A summary cannot read a deleted prefix. Preserve the prior wire prefix for
  an unchanged prompt in a run. Count only matching Pi receipts.
* Test automatic, explicit and duplicate loading, a real TUI, headless,
  reload, shutdown and switching. Check serialized declarations and disk,
  not just handler return values. An upstream change to hook ordering,
  projection, persistence or error handling should fail a behavioral test.
* First compare native Pi, the current extension and minimal alternatives.
  Keep changes that improve safety, remove work or simplify maintenance
  under equivalent behavior. Measure full requests and individual costs.
  Do not trust mtime, the length of a conversation or a wall clock as proof
  of identical content. Include traces on and off, and slow observers.

## Ledger, work file and RefVault

Pi's append-only session journal is the ledger. Freehand consumes the active
branch projection. It never rewrites recorded messages, tool results or usage.
Pi still persists its original event payloads. A user with filesystem access
can modify local files. The append-only guarantee applies to Freehand edits
through the extension, without OS-level protection against Bash.

The default file is `<runtime>/sessions/<id>/work/transcript.json`.
Keep `base_rev` from the latest publication. Modify only `messages`.
Each publication issues a fresh revision. A stale revision or naked array
cannot replace the working view. The example omits any attachment.

```json
{"base_rev":"<current revision>","messages":[{"role":"user","content":"Continue the migration."}]}
```

Text above 4096 UTF-8 bytes, images, reasoning, tool arguments, signatures
and provider metadata become typed SHA-256 objects. A tool call retains its
ID and name for pairing. Each `$ref` must belong to the current publication
and match the expected type and digest. To replace a signed text block,
remove its block-level handle. New inline text must fit the limit. Import a
local image with `{"type":"image_file","path":"fixture.png"}`. Publication
replaces the import with a handle. An image header check cannot guarantee
that the provider will decode the file.

A change to historical content invalidates dependent reasoning.
Freehand keeps the unchanged prefix and removes historical thinking blocks
from the first changed row onward. A pure append keeps the old prefix.
Visible answers, tool calls, their results and the active exchange remain.
Remove visible copies of obsolete data explicitly. The journal and prior
traces still contain the original events.

RefVault indexes native payloads on the current journal branch by type and
digest. A matching payload uses those bytes directly. Freehand writes a
separate object only when it has no match, for example an imported image.
The index follows the journal suffix on append and rebuilds on branch change.
Hydration checks type and digest again. Pi may record the same data in
multiple events. Prior objects, audit traces and backups remain intact.

A publication authorizes its exact ordered handles. When a normal append
extends the previous list, the cursor stores a parent revision, the added
handles and a digest of the full list. A replacement or changed prefix
stores a new list. Reopen resolves parents on the active branch and checks
the digest. A lost ancestor or inconsistent digest blocks transport. Rebuilding
the list from the current native projection could lose a handle issued by
an earlier hook or authorize one the edit never received.

Back up the journal **and** its sibling `.freehand/<session-id>/` if present.
Never prune objects by inspecting only the current work file. Other branches
and pending recovery can still refer to them. Forks import inherited objects
on first use. Keep every ancestor journal and vault until those objects are
local. A missing intermediate object permits looking farther back. A corrupt
object, symlink or cycle stops the lookup.
Sessions without a journal use `<runtime>/sessions/<id>/vault/` and have no
process restart guarantee. Trace hashes cannot restore payloads.

### Legacy drafts

Freehand imports an edited array at the previous default path or an explicit
draft path only when a completed publication on the same branch identifies
the cut. It checks the position and fingerprint, validates the array, and
requires opaque data to match the published view. A native edit after the
cut, conflicting files, unverified attachments or a missing receipt block
automatic import. Resolve the conflict [locally](../README.md#transcript-edits-pi-1120).

The previous default file stays in place. Before replacing an explicit file,
Freehand saves its exact bytes in a private `.legacy-<sha256>` sibling.
It adds later journal rows once and records the import as a pending revision.
The next open uses that revision. A process interruption during publication
uses the [ordinary recovery path](recovery.md).

### Confirmation and rejection

1. Freehand checks the revision and structure, expands references, and pairs
   calls with recorded results. One journal override holds the candidate,
   new rows and the indexes of rows eligible for rollback. Freehand stages a
   private file, records intent, renames it, then records publication.
2. A successful main response appends `view_confirm`. Until then the pending
   revision survives reopen. Side reads, compaction and warming wait. Each
   edit narrows the fallback to unchanged groups still in the candidate.
   A call and its results form a single group. Each duplicate counts once.
   Older pending records with a full fallback use the same rule on reopen.
3. A failed main reply with observed HTTP 400, 413, 415 or 422 that passes
   the error filter appends `view_revert` and queues one continuation.
   The diagnostic must identify an image, message content, ordering or tool
   exchange affected by rollback. Freehand compares the complete submitted
   and prospective fallback views, including later inputs. A named call must
   change. Responses reports just the call ID portion of a Pi composite ID.
   Image errors stay pending if any image would remain. The extension cannot
   safely map a provider's numeric field path back through SDK conversion.
   OpenAI Responses can accept the HTTP request and then reject a PNG
   during streaming. On `openai/openai-responses`, Freehand also handles
   HTTP 200 followed by a terminal error ending in
   `could not parse image: unexpected end of file` if the pending view
   contains a user image and the fallback has no image. It records status 200
   and reason `image_parse_error`. Other stream errors stay pending.
   The fallback orders retained groups as in the accepted view and keeps
   subsequent inputs and tool outcomes. Deleted rows and previous versions
   of changed groups stay out. The task may need restating if no usable
   instructions remain. A second rejection without a pending revision
   cannot trigger another rollback.
4. A bare status and unrecognized errors stay pending. Known billing,
   authentication, quota, rate-limit and missing-model errors are excluded. Other statuses, aborts and failures without an HTTP response
   leave the edit pending. Pi supplies status without a request ID. Use one
   writer and a trusted physical provider. A status alone cannot establish
   which field caused rejection. Local validation errors follow [repair](repair.md).
   A concurrent rewrite or missing object can block recovery. Keep the original
   files and resolve the conflict before retrying.

### Interrupted Bash operations

After an interrupted Bash action, check the external result before
authorizing more commands. Freehand scans the whole
session for unpaired calls and interrupted results. It blocks normal
model Bash and supported forks until the operator confirms at an idle
interactive input. Declining keeps Bash paused. In a headless session,
stop that writer and open the same session interactively to reconcile.
A verified action must never be requested again. Repair still accepts
only the exact output-only command selected by its own validator.
Limitations include
signal-like exit codes and the absence of a transaction with the shell.

### Run both gates

Run `npm run check:pi` with each SDK as described in the [upgrade procedure](#upgrade-procedure).
The [recovery matrix](recovery.md) covers process interruption and prior formats.
Keep formal results, holdout data and later diagnostics separate.
See the [v0.2.0 release decision](freehand-release.md) for the exception.
Gate 2 requires **GLM-5.3-Flash, DeepSeek-Flash, gpt-6.2-sol, and gpt-6.3-astra**.
GLM uses Chat Completions, DeepSeek uses Anthropic Messages, and both GPT
models use OpenAI Responses. Successful replies must identify the requested
model in the raw stream. Use an authenticated Pi installation, a verified
installed package root, and a new
output directory. The command runs live, billable requests with synthetic
data in disposable sessions. It makes no changes to the installed package.

```sh
base="$HOME/.pi/agent/git/github.com/cunninglab/pi-workbench"
out=$(mktemp -d)/gate2
node scripts/freehand-gate2.mjs "$base" "$out"
node scripts/freehand-gate2.mjs --verify "$out"
node scripts/freehand-gate2.mjs --check-cost "$out"
```

The first command alternates the order of both versions. Each model runs
six pairs with 224 inventory rows and two pairs with 641 rows. Each task
requires exact answers, one Bash effect, and recall after reopening.
Separate cases check stale revisions and real provider rejections. A
candidate-only probe asks the model for current Git state and estimated
free context before and after Bash changes a worktree.

Both flags check saved receipts offline. A behavioral pass requires all
four models. Missing cache creation counts leave the DeepSeek input total
incomplete. The cost check also fails if either workload costs more on any
model. Pi estimates depend on the SDK price table and available usage.
Compare them with provider invoices before budgeting.

The separate `scripts/freehand-online.mjs PROVIDER MODEL image` diagnostic
runs a valid edit followed by an invalid PNG import. Mode `role` injects
an invalid role at the provider boundary. The paired no-tools control
`scripts/freehand-cache.mjs PROVIDER MODEL` uses 20 requests per family.

For a local exercise, run `node scripts/freehand-long.mjs --synthetic "$base"`
with a separate v0.1.4 checkout as the control. The four tasks cover code,
long recall, editing and recovery after interruption. Use the original
long-task scorer for live receipts. Include failed attempts and report
missing usage separately.

## Delegation through Bash

On normal requests Freehand appends this hint to the Bash description:
`pi -p [--no-tools | --tools read,grep,find,ls]`.
It adds no delegation instructions to the system prompt and needs no
workflow plugin. With `pi` on the Bash path, the model can use print mode
to run a separate worker. The model decides when to split work. The task
or workflow sets any requirements for reviewers, permissions and evidence.

A skill or extension can name tools outside the current loadout. Freehand
leaves those instructions intact. They do not grant access to those tools.
A forced prompt replaces the system text. Editing the draft does not edit
the tool declaration. Repair requests omit the hint. Sidechat has no tools.

Freehand limits declarations and calls to tools that are both active and
selected. It never restores a disabled tool.

- **Writable:** If Bash is available, it is the only tool. This is the
  default for the main session and `pi -p` workers.
- **Read-only:** `pi -p --no-session --tools read,grep,find,ls` lets a worker
  inspect files. A subset such as `--tools read,grep` stays a subset.
  Without Bash, Freehand strips everything except those four readers,
  including `edit`, `write` and orchestration tools.
- **Text-only:** `--no-tools` or a selection with no eligible tools leaves
  the worker without tools.

Without Bash there is no delegation hint, Bash repair command or
transcript self-editing instruction in the system prompt (external edits to
`transcript.json` still apply on saved sessions). Repair blocks even read-only
calls. Hiding a declaration in a request does not deactivate the tool. A
plugin that only hides Bash can leave a repair command in the diagnostic
without a visible tool to run it.

If a trusted policy runs before Freehand in `before_agent_start`, calling
`pi.setActiveTools(["bash"])` alone may leave Bash off after a text-only
turn. Pi passes a snapshot of the selected tools to the handlers. An empty
snapshot looks the same as an explicit denial. When the policy authorizes
Bash again, set both the active tools and `event.systemPromptOptions.selectedTools`
to `["bash"]` in the same handler. Do not override another policy's denial.

Trusted extensions can change tools or requests. To load skills without
an optional extension, Pi accepts
`"extensions": []` on that package's entry in `packages`. This also removes
that package's hooks and policies. Keep any required controls enabled.

Print mode alone can save a session and does not disable tools. For example,
to send a task to a chosen model without saving a Pi session journal:

```sh
pi -p --no-session --model PROVIDER/ID < task.txt
```

Bash waits for each foreground worker. Pi loads the child's settings and
project context, not the parent's CLI flags. Check the provider, project
context, extensions and permissions before sending the task. `--no-session`
does not isolate files, suppress all traces or enforce a budget.

Freehand still writes an editable `transcript.json` during the run. On
`quit`, it removes an unchanged default draft it created for a session
without a journal, even if the provider rejected the request. It keeps
explicit paths, pre-existing files, pending edits and unresolved repairs.
A reload or forced exit can leave a draft behind. For sensitive material,
use a private, disposable runtime directory per worker. Check the directory
before discarding it.

### Checking a text review

For a text-only review, add `--no-tools --mode json` to the worker command.

Redirect events and errors to files in a fresh private directory per worker.
Raw events can include system instructions and intermediate results. Filter
them locally. Return only the receipt and answer to the parent model. This
filter does not limit what the worker sends to its own provider.

Give each reviewer the original material without another reviewer's findings.
Check the last assistant `message_end` in the worker's JSONL. Require a
nonempty answer and `stopReason` set to `stop`. Verify that no tools ran
for a text review. If the answer contains only a tool call written as text,
count the review as missing. Do not run the text as a command. Check the
evidence for any claimed execution.

Match `provider` and `model` to the requested route. Check any `responseModel`
against the allowed models. The `model` field names the requested
model. In Pi 1.12.0, `openai-responses` can omit a different
model ID reported by the provider. A missing `responseModel` does not
confirm which model answered. If identity matters and the receipt is
inconclusive, check the provider's record for that response.

The responder's identity alone does not prove who did the work. A successful
exit does not prove a review took place. Two sessions or two model IDs do
not prove two model families. If required evidence is missing,
the review remains blocked. Freehand does not insert these steps into model
requests, launch workers or enforce a review gate.

## Model-visible usage

Freehand starts a new run at each Pi `session_start`, including reload and
reopen. It counts successful assistant replies, including repair replies.
Errors and aborts do not advance the counter. Editing the draft cannot change
these totals. Each outgoing request gets a fresh reading.

Freehand appends one EphemeralTail after Pi converts a normal request and
after calltrace captures the static payload. For ordinary Chat Completions
turns it extends the final user or tool content. A tool string receives a
blank line followed by telemetry. Block content receives a final text
block. The SDK result and journal keep the original bytes. This keeps the
call ID and tool role last. A top-level cache marker requires a separate
message after the marked row. Anthropic and Bedrock retain explicit SDK
cache markers before the final block. Providers with implicit
caching control their own cache boundaries. The next request omits the previous
runtime attachment. This can prevent a Codex WebSocket delta from matching its previous
request. Neither cache hits nor transport savings are guaranteed. Unknown
adapter shapes pass through. Repair diagnostics omit the tail.

An assistant may echo a reading.
The journal records that response. When projecting history for the SDK,
Freehand omits thinking blocks with recognizable old readings. It preserves
visible answers and the active tool exchange. Diagnostic traces replace
matching string values with a redaction marker. The native journal keeps
the original event. Freehand cannot detect arbitrary
paraphrases or guarantee that the provider will never quote the tail.

On OpenAI Responses, `openai/gpt-6.2-sol` and `openai/gpt-6.3-astra` take
the compact tail in top-level `instructions`. These models place this
field after the eligible input cache boundaries, as described in the
[OpenAI caching guide](https://developers.openai.com/api/docs/guides/prompt-caching).
The original user and tool inputs stay byte-for-byte intact. Freehand
skips leading developer tool declarations and checks the first system
or developer message for Pi's exact working directory. Only a fixed
`<cwd>` reference and formatted readings enter `instructions`. An existing
instruction field or a missing directory match selects the in-band
fallback. Other Responses models keep the in-band tail.

On these GPT routes, `zai-coding-cn` Chat Completions and
`minimax-cn/DeepSeek-Flash` Messages the fixed prompt describes the compact
tail. The turn line lists the turn number, estimated free tokens
over window size, cache hit rate and cost. After a successful response it
also includes the last input size, cumulative input/output/cached tokens
and elapsed seconds. The environment line lists cwd, Git status,
background process count and sample age. A question mark means unavailable.
Freehand uses `<cwd>` only when the initial system message or the Messages
system field contains Pi's exact directory section. Otherwise it sends the
JSON-escaped path. On DeepSeek the reading follows the SDK's existing
cache marker, including after tool results.
The next request omits the previous reading.

The tail includes estimated headroom from the current serialized payload
using four characters per token and a fixed allowance for inline image data.
It excludes the tail and any output reserve. The hit rate covers measured
input since startup. Before each normal provider request Freehand discards
the prior sample and probes the current cwd. The two probes share an 80 ms
deadline. Each reports its own result or marks it unavailable. A busy
event loop can delay the timer. A newer request or shutdown cancels the
pending observation. Age starts at collection time. Samples expire after
two seconds or on a directory change. An external process can still change
the environment between sampling and model execution.
Git runs only in detected worktrees,
with per-command time and output limits. Repositories with external clean
filters report unavailable.
Nested submodule changes are excluded. Linux reports a count of same-user
processes in this cwd without a controlling terminal outside Pi's OS session,
with a 512-process scan limit. This is a process count, not a job registry.
No process commands or dirty paths are sent. The cwd is visible to the provider.

`last request input` describes the previous successful reply in this run.
It excludes pending edits and new messages. The first request shows
`unavailable`. A missing or inconsistent receipt changes the next reading to
`unknown`, even after a measured reply.

`run in/out/hit` sums complete Pi usage records. Input includes uncached
tokens, cache reads, and cache writes. Hits are the read subset. For 30
uncached tokens, 100 reads, 20 writes, and 5 output tokens, the line shows
`150/5/100`. Reasoning and long-retention writes already count in their
parent fields.

Pi can fill missing fields with zero. Freehand checks for nonnegative integer
counts, positive combined input, and a matching total. For Chat Completions
it also checks the reported prompt and completion counts before Pi fills
gaps. A missing cache-read counter on a measured Chat Completions receipt
makes the cumulative hit count and rate unknown. Explicit zero is valid.
If entire receipts are missing, a partial rate uses only measured inputs.
This also distinguishes a fully cached prompt from a missing prompt count
and accepts an explicit zero output. The meter matches counts by response
ID so a concurrent cache refresh cannot replace the main reading. It keeps
only IDs and counts for the current turn. If streams omit or reuse IDs,
Freehand cannot reliably distinguish overlapping receipts.

For Anthropic Messages, Freehand checks the raw input, output, cache read,
and cache creation counters across the start and delta events. An omitted
counter makes token totals and the hit rate unknown or partial. A provider
zero counts as observed. Pi can still estimate cost from available inputs
and outputs. The tail marks this with `est`.

Without a raw Chat Completions receipt, Freehand requires positive output.
This can omit genuine zero-output replies. Other omissions can go undetected
if Pi supplies consistent counts. These checks affect only the meter.
Pi retains its own compaction estimates.

Cost has separate coverage. A provider-reported total can establish a
zero charge even without token counts. A positive catalog estimate requires
complete usage and marks the sum `est`. A zero catalog total alone cannot
establish a free request. The meter cannot verify the provider's bill.

After a reply, each sum shows `unknown` until it has a usable sample.
`partial` marks a subtotal that omits one or more replies. Later receipts
update that subtotal and leave the gap visible until the next run.

## Upgrade procedure

Use a non-live worktree on Linux. The CLI test needs a PTY, Python 3, Bash,
and Node. The browser suite uses /usr/bin/chromium. The original host used
Node 26.13.1 and Chromium 156. The only project development dependencies
are the compiler and Node declarations. Use a private npm prefix for an
uninstalled Pi candidate. Pin the version selected from the
[npm release metadata](https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest).

```sh
npm ci --ignore-scripts
# Example with two existing installs. Substitute the current and target SDKs.
releases="$HOME/.pi/agent/install/releases"
entry=node_modules/@earendil-works/pi-coding-agent/dist/index.js
old="$releases/1.11.0/$entry"
next="$releases/1.12.0/$entry"
npm run check:pi -- "$old"
npm run check:pi -- "$next"
# For an uninstalled candidate use a separate temp prefix instead.
# prefix=$(mktemp -d)
# npm install --prefix "$prefix" "@earendil-works/pi-coding-agent@$version"
# next="$prefix/$entry"
# npm run check:pi -- "$next"
```

1. Compare the installed CLI's package version to the actual SDK resolved
   by `apps/session-hub/src/spawner.ts`. Explicit `SHE_PI_PI_DIST` wins over
   the managed release. The original README/package metadata said 1.10.0.
   Neither specified development dependencies nor an SDK type resolution.
   The release pointer, installed Pi packages and npm stable label all
   reported 1.12.0 on 2026-12-26. The adjacent local install was 1.11.0.
2. The check command resolves the SDK's ESM dependencies, requires matching
   versions of coding-agent, agent-core, ai and tui, and binds strict TypeScript
   to their actual declarations. It uses a temporary home and read-only packages
   staged from the working tree. Sidechat runs under the Pi loader, so its
   strict type check allows TypeScript constructor parameter properties. It runs `npm test`, then a real bundled CLI through PTY
   discovery, pending edit, idle reload, session replacement, shutdown and
   explicit print mode. A type error, unexpected transport or leaked listener
   fails the check. Save stdout and stderr. A standalone test run does not
   establish that types and executable refer to the same release.
3. Run the [cross-process recovery matrix](recovery.md) with the last deployed
   extension and the candidate. Inspect the raw wires, not just exit codes.
   If a cut no longer triggers, identify the new persistence boundary first.
   Preserve an old-reader control. Keep mixed-version tests sequential per file.
4. Repeat the [performance runs](bench-pi.md) and [I/O probes](io-evidence.md)
   on the same filesystem. Compare warm and cold samples separately. Check
   normalized payloads, edit retention, trace counts, GC and worst cases.
   Include a fixture for each new provider declaration and image representation.
5. Recheck the [extension event contract](https://docs.earendil.com/pi/latest/extensions)
   against the selected release's installed source. Review changed assumptions
   below, then independently rerun failures with a clean checkout. No automatic
   switch of global symlinks, Hub restart or push is part of these commands.

## Ownership and failure boundaries

| Pi location under dist/core | Dependency and observable check |
| --- | --- |
| resource-loader.js, event-bus.js, extensions/loader.js | Discovery can run twice before binding. Subscribers run synchronously through their first await. Invalidating a runner removes subscriptions. A discovery-only instance must never claim ownership. Count publication receipts and check the wire across repeated loads. |
| agent-session.js | Pi gives explicit changes to `selectedTools` priority over the live tool list. When any allowed tool remains, Freehand narrows the live list without creating a prompt override. Test a later deactivation after the host restores multiple tools. |
| agent-session.js, agent-session-runtime.js | Session shutdown precedes replacement or reload. Plain SDK dispose alone does not dispatch shutdown. The Hub explicitly emits it. Check socket replacement, removal, fresh draft paths and branch state. |
| extensions/runner.js, sdk.js | Context receives cloned conversation rows. Pi restores system and tool state. Handlers can replace previous results. Test the actual adapter output after an earlier plugin changes it. |
| session-manager.js | Journal entries include parents, custom entries have no visible message, and projection applies native omissions. The marker survives removal of the message next to it. Test live changes, equal timestamps, branch navigation and interruption. |
| agent-session.js, extensions/runner.js | Pi catches hook exceptions and may otherwise continue. Ordinary requests must stop on invalid drafts. Edited compaction depends on mutable preparation. Freezing that event is an upstream-change simulation. The old hook leaked a fourth request. The new one cancels. |
| cache-warmer.js, agent-session.js | Warming can replay the prior request without another context transform. Check the actual SDK decision hook on changed, unreadable and clean files. Test threshold and overflow separately. |
| pi-ai/dist/api, pi-agent-core/dist | Provider conversion and transport follow context. Preserve zeroed receipts for unmeasured assistants and one matching measured response. Verify output budget changes after edits, prompt changes and model round trips. |

The SDK remains unmodified. These checks depend on observable behavior beyond
the TypeScript API, including error handling, callback order, the default
compactor using the modified object, and provider payload shapes. Independent
plugins execute trusted code. A later plugin can replace the outgoing body,
override a cache decision or inspect the original journal. Virtual routing
can see raw rows before Freehand. No public hook can sandbox another plugin.

## Local context view

A trusted extension can emit `she-pi.read-context.v1` on `pi.events` with
`{ sessionId, accept }`. The active Freehand owner calls `accept` synchronously
for its session. A missing callback means the view is unavailable. `null` means
the current draft or session view could not be confirmed.

A confirmed view contains an opaque string `revision` and a detached
`messages: AgentMessage[]` snapshot. It includes the adopted Freehand draft and
sealed history from Pi's active branch. It excludes system messages and
manual Bash executions marked `!!`. A recorded tool call without a sealed
result has an outcome-unknown placeholder. This covers in-flight calls and
calls that never recorded a result.

Use Pi's public `convertToLlm` to interpret the snapshot. Before sending it to a
side model, select the evidence fields. Keep text, images, historical commands,
and paired results, including errors. Exclude thinking, signatures, and
internal metadata. Render calls as historical evidence with an unambiguous
association to their results. The event is for trusted in-process extensions.

Read the view immediately before each use. Compare revisions by equality.
Ordinary appends and sealed tool results keep the revision. Draft adoption,
native edits, compaction, tree changes, and reloads change it. Stop sending while the view is
unavailable. Discard dependent history before using a changed revision.
An empty new session returns an empty `messages` array with a revision.

## Work per request

1. Read the draft if a publication exists and hash its actual bytes.
   Decode and validate only changed content. Encountering invalid UTF-8
   prevents adoption, just like invalid JSON.
2. Recover the suffix after an accepted edit from Pi. Re-project when a
   native context edit has moved the boundary. Validate pending tool pairs.
3. Publish the next working view before dispatch. The published object
   omits run telemetry. It must include new user and tool rows even when the
   operator has made no edits. Keep the intent and receipt in Pi's journal.
4. Prepare SDK messages with matching usage only. Let Pi convert them.
   Restrict declarations, record the sanitized static request if enabled,
   then append the current tail.
   The Bridge is unnecessary for terminal-only operation.

## Why keep these steps

* Native Pi alone runs Bash, handles tools, retries and estimates usage, and
  persists a branch tree. The native benchmark has no editable file. Native
  context edits replace or omit existing rows. The product also supports
  insertion, reorder, image expansion and whole-view repair. Implementing
  that as a sequence of native omissions would expose intermediate states.
  The double-interruption experiment demonstrates exactly that failure
  for native recovery. Keep one custom override and the native suffix.
* The session manager is read-only to an extension. The old implementation
  wrote an owner symbol into it and claimed a loader at discovery. Two
  discovery passes yielded read, bash, edit and write in one real request.
  One startup query now resolves options and ownership without that mutation.
  No extra tool, registry service or Pi runtime dependency is needed.
* Commit intent to Pi, rename the temporary file, then confirm. Only the
  confirmation distinguishes an external rewrite after publication from a
  failed rename followed by conflicting edits. In-memory Pi uses the same
  custom entries so idle reload does not drop a pending edit. In-memory
  state has no process-restart guarantee. The work file now carries a revision.
  An [unpublished legacy array](#legacy-drafts) needs a verifiable publication boundary.
* Use journal position as the authority, and fingerprint at the projected
  position as a consistency check. The old timestamp fallback could restore
  deleted content and discard late rows. Identical messages can occupy
  different positions. Recompute cuts after native edits. Otherwise walk
  only the new parent links to the last confirmation. The local prototype
  measured 0.009 / 0.257 / 1.855 ms per full projection at 10 / 1,000 /
  10,000 rows. Walking the fixed two-entry suffix took under 0.001 ms on
  this microbenchmark. This is a cost comparison of the lookup alone.
* Read and hash every file. Device, inode, size, mtime and ctime collide in
  real writes. Decode bytes only for a changed draft and reject malformed
  UTF-8. Adding a second history-sized string cache would retain an extra
  copy. The working file and the provider payload still require linear work
  in bytes. Repeated full publications over a growing session can cost
  quadratic total bytes. No fsync or machine-power-loss guarantee is implied.
* Keep transient data out of historical messages. Pi owns the receipts.
  Recompute the current [usage line](#model-visible-usage) for each dispatch.
* Recorder and Bridge failure isolation need separate behavior. A slow
  reader reconnects for a snapshot. A partial recorder write disables
  appends until reopen. Traces never drive recovery. File recovery and
  socket behavior are covered in the I/O report.

## Rollback and evidence

This branch leaves the live checkout untouched. To reject the candidate,
keep using the original checkout. For a later authorized rollback, preserve
the journal, draft and traces, stop all writers, and use the previous matching
Pi and extension pair together. Test a copy first. Older readers can reintroduce
the defects described above. Reverse migration of a new live session is
outside this forward matrix. A deletion from a draft never erases old logs.

Host-local raw evidence is indexed in `../harness-research/.audit/freehand26/README.md`.
It is excluded from Git. The committed runners generate fresh samples.
The directory includes `env.log`, `baseline`, `red-*`, `proto.mjs`,
`boundary.mjs`, the corresponding observations, and separate `recovery/`,
`bench/` and `io/` runs. All sessions used for fault injection were synthetic.

For an indicative token comparison, the separate local `token-sample/probe.mjs`
used `js-tiktoken@1.0.21` with `o200k_base` on the uncompressed first
repetition of the short workload. It sums the content fields including system
text after replacing the random directory suffix and elapsed seconds. First
request text was 474 native and 449 with either Freehand. At request 12 the
counts were 529 and 979 respectively. The extra 450 tokens at that point
include replayed telemetry in that earlier version. These measurements
do not describe the current tail.
This one illustrative encoding excludes protocol framing and tool schemas.
It cannot predict a provider invoice. The tokenizer is outside the project
dependencies. Run the local probe against `bench/d431f63-measured` (the
directory containing `short-*-0.json.gz`) to reproduce these observations.

## Integration and falsification

The isolated worktree used `npm ci --ignore-scripts`. Both version-specific
checks passed on candidate runtime `d431f63` using TypeScript 5.9.3.
Each ran 100 tests, zero skipped, including Chromium desktop, mobile,
10,000-line output, Hub authentication, headless, streaming, transport,
compaction, branch and Bridge cases. Each bundled CLI test captured four
requests. Logs are `d431f63/verified-1.11.0.log` and `d431f63/verified-1.12.0.log`. An early
PTY driver observed EIO just before the process exit status was available.
It now waits for exit on that path and still requires successful exit and
socket removal.

The seeded state test models 48 transitions, checking the complete sequence
of user markers on the wire after edits, invalid JSON, blocked input, reload
and fresh SDK opens. A real aborted Bash process wrote its effect once.
After reopen the provider saw one matching call and result. Four isolated
mutants disabled native edit detection, ignored draft bytes, skipped
publication confirmation or allowed warming of a dirty file. A different
behavioral test failed for each. See `d431f63/mutate.sh`, `d431f63/mutants` and
`mutant-*.log`. The warming test exercises Pi's decision dispatch. It does
not wait for a remote cache to expire.

The provider tests add a declaration through an earlier plugin. The old
filter let that extra tool through on Google Generative AI and Pi Messages.
An independent reviewer then reproduced the same failure for Kimi-style
mid-conversation declarations in Chat Completions. A request with the
right top-level list can still declare a tool in a system row. Regressions
also caught Anthropic tool additions and Responses search results. One
visitor now selects the declaration sites for both enforcement and trace
summaries. It skips argument objects and results. Removing the last
declaration drops an otherwise empty system row. An empty search output
remains paired with the search call.

The five HTTP adapters above use a deliberate HTTP 400 after capturing
the JSON. Tests include both Anthropic spelling paths. Pi's Anthropic
OAuth formatting converts the registered `bash` to `Bash` and converts
it back on receipt. Freehand matches title case only for that API when Pi
prepends its Claude Code identity block and emits a top-level title-cased
Claude Code alias (`Bash`, `Read` or `Grep`) from the allowed tools. Pi 1.11
and 1.12 capitalize `Bash`, `Read` and `Grep` while leaving `find` and `ls`
lowercase, so all four readers (`Read`, `Grep`, `find`, `ls`) survive on
native OAuth requests while lowercase aliases (`bash`, `read`, `grep`) and
unallowed tools are stripped. Inferring it
from the beta flags failed on a custom `anthropic-beta` header and left
an empty list. A change to Pi's identity text should trip the OAuth
fixtures. They cover default and custom betas and an earlier plugin
prepending the opposite spelling. An independent local SSE probe
confirmed the return path on both SDKs with a synthetic marker, one real
Bash effect and a paired result on the second request. See
`reviewer-integration/README.md` for the probe and `d431f63/review*.log`
for the final independent runs. Real OAuth and service-side policy were
not tested. Bedrock coverage stops at Pi's pre-serialization object and
trace bytes.
Recovery and performance used streamed Chat Completions on loopback.

The same review found that malformed signatures could pass local
validation. Pi's public thinking, text and tool-call signatures are optional
strings. Each non-string fixture reached a third request on the old code.
The new gate rejects it before committing an override, blocks compaction
and permits explicit repair. Strings remain opaque. An adapter can still reject a malformed string. Current
work files represent provider metadata with opaque handles. See `red-review`, `red-signatures` and the two green logs.

An earlier independent review reproduced a torn log followed by another
write, a lost user row after native omissions and a lost row during
compaction. All three have regression tests. Replaying the reviewer's
independent `d431f63/probe.mjs` on both SDKs found the new user in the
actual request in both cases. A separate exploratory duplicate-loader
probe stalled with an unisolated setup. It produced no result. The
isolated SDK test and CLI checks above are the evidence for loader behavior.

The two installed releases differ in 88 JavaScript paths, including
renamed bundle chunks, across 753 files per release under `pi-*/dist`.
Their unbundled session manager, resource loader, extension runner, agent
session, cache warmer and the three inspected OpenAI and Anthropic adapter
files have identical bytes. See `sdk-delta.json` in the evidence directory.
That overlap limits how much an adjacent-release pass tells us about a
future storage or API rewrite. Keep the fault and event-drift checks.
No external model, account or user conversation was used.
