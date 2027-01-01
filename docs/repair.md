# Freehand working memory and recovery · 2026-12-27

A model may replace its whole working memory. Its ability to get a diagnostic
must survive that replacement. Pi records the execution history. Freehand
separately records **where repair began** and validates the candidate locally.
Even an empty draft cannot remove the runtime's recovery rules.

A physical model may accept a precise removal or ask for help. This is a
conditional opportunity to recover. Refusing to disclose withheld information
sometimes means the model cannot finish the task alone.

## What happened

All positions below are zero-based. Private files, transcripts, commands and
tool outputs stay outside the repository. The read-only evidence consists of
a 2,840-entry journal and the last 22-row draft. There are 1,731 native message
entries, 502 cursors, 50 overrides and 552 publication receipts. Both files
were copied and hashed before experimentation. Times are UTC on December 27.

| Time | Observation |
|---|---|
| 08:26:51.974–.976 | The override at record 2739 plus eligible native messages through 2828 reconstruct 603 rows. The formatted view hashes to the digest at 2829 and receipt at 2830. A preceding assistant receipt at 2825 reports 224,924 input plus cache-read tokens. |
| 08:27:19.339 | The assistant at 2831 issued three Bash calls. The first checked a late user row at 594 and retained rows 0–11 and 593–602. Parsing the resulting slice gives exactly the 22-row incident draft. The cut omitted 581 rows. |
| 08:27:19.597–.764 | Pi recorded all three current results at 2832–2834, then the first aborted assistant at 2835. No new publication succeeded. |
| 08:38:17.765–.909 and 08:38:47.172–.281 | Each new input was recorded, followed by another aborted assistant. The last four records are 2836–2839. |

The recovered publication describes what the model could edit. The old
prompt exposed the path and advised pairing. The operation's own description
indicates trimming older tool work. Pressure to free space is plausible.
The evidence establishes neither the exact serialized historical request nor
the model's internal reason for choosing the cut. The late-row check proved
nothing about the earlier group.

In draft row 11 (the twelfth message), text and thinking precede three
tool calls. Their original results occupied rows 12–14 and match journal
records 1860–1862 by ID, all with `isError: false`. The cut retained the
calls. Row 12 now starts another assistant message from old row 593.
The old validator reported `Interrupted tool sequence at message 12` at
the first impossible successor. The missing results belong to an older
group. The three results of the editing turn itself still exist.

At d34db62 a changed digest made the context hook parse the candidate,
append native messages since the cursor and validate the combined array.
An exception reached one catch-all that called `ctx.abort()` and replaced the
reason with a local-file error. No model request could explain the failure.
Both the file and the last confirmation stayed put. Every subsequent input
hit the same bad prefix. Previous rejection tests asserted the absence of
a request and stopped before testing a next reasoning turn.

An isolated replay used the original bytes, Pi 1.12.0 SessionManager, the
registered extension handlers and simulated context. Historical commands
never ran. No private model request was made. At both the first failure cut
and the final snapshot, the old hook aborted on initial bind, rebind and
reopen. Reload and restart with the same file preserve the damage. Losing
the runtime directory can discard unconfirmed edits and expose the omitted
material again. Restart alone is unsafe as a repair strategy.

**Recovery of this incident.** The minimally destructive proposal removes
only `/11/content/4`, `/11/content/3` and `/11/content/2`, in that order.
It keeps the 22 rows, including text and thinking. It restores no result.
Both the old extension with a manually corrected private copy and the new
extension with simulated approval adopted the prefix and the six pending
records (2831–2834, 2836 and 2838) exactly once. Both reopened with 29 rows,
including a synthetic check input in the old test or a runtime reminder in
the new test. The original journal was a byte prefix of each replay journal.
Historical usage is removed from the editable prefix upon adoption.

For an actual recovery, save and recheck **both** originals, confirm the
desired deletion and work only on the unchanged, idle branch. Replace only
the pre-merge draft using a same-directory private file and atomic rename.
Never install a replay's published transcript or journal. It already contains
the suffix. Continue once, without reissuing historical commands or resending
the two recorded inputs. If either digest changed, reconstruct the new cut
first. The owner's private runbook includes the exact checks and verified file.

## State, authority and transitions

| State | Authority and use |
|---|---|
| J | Pi's branch, native messages, execution records, omissions and summaries. Only recorded results establish what Pi observed. |
| C | Latest usable publication on this branch. A cursor locates its native cut. An override additionally stores the replacement prefix. A receipt confirms the file digest. |
| D | Session-local draft. The model can delete, summarize, rewrite, reorder, repeat, or replace any paired working content, by setting `messages` to `[]` while retaining `base_rev`. A rewritten record is a memory claim, never evidence of execution. |
| R | Optional journal marker after C. It separates task work from repair exchanges. The next override consumes it. One optional in-memory proposal binds a patch to a file generation and a single tool call. |

Pi owns tool execution, raw history and projection, including native context
edits. The model chooses cognitive content. Freehand owns cut reconciliation,
local types and pairing, publication, recovery and the Bash-only declaration.
The selected adapter converts Pi messages into its protocol. Tool protocols
need corresponding results. Freehand additionally requires a contiguous group
with unique nonempty IDs within that group and matching names. Result order
within the group can vary. Names, local array positions, the JSON file and
the publication records are extension conventions. A structurally accepted
view can still fail at a provider, including for signatures, images, size or
a model-specific ordering rule. Freehand checks signature types, never their
provider-specific meaning.

1. **Read.** Reconcile C against the branch projection. Hash actual bytes.
   A modified D must retain the published `base_rev` and be valid on its own. A native suffix cannot complete a
   fabricated or truncated group in D. Compare the normalized prefix alone,
   and attach the native suffix once. Existing image expansion, historical
   usage stripping and turn decorations have separate purposes.
2. **Quarantine.** A draft error with a known publication on a physical model
   appends R before the first diagnostic. D and C remain unchanged. The only
   non-system message is a runtime diagnostic. It excludes user history,
   pending input, draft values, call IDs, arguments, results and previous
   repair answers. The system prompt, project instructions, model and
   environment metadata still apply. Structural positions and counts are
   disclosed. No new model tool is added.
3. **Propose.** For consecutive groups missing results, try removing only
   unmatched calls and rows made empty by removing those calls. Validate the
   entire proposed copy. Refuse a lossy JSON round trip, more than 128 blocks
   in an affected row, an oversized path list or a preview over 4,096
   characters. Show fixed block types, counts, positions and a reverse-order
   removal patch rooted at `/messages`. There is no automatic acceptance.
4. **Authorize.** During repair, the pre-execution hook permits just one Bash
   command, a literal printf of the proposed patch. Reject arbitrary shell
   commands, duplicate approvals and tool output substitutions. Verify the
   call ID, name, command, successful result and single text payload. Stage a
   private file, then recheck the original generation including its hash
   before rename. On a changed generation, reread the latest candidate.
   Approval changes D only. There is no extra durable candidate store.
5. **Commit.** On the next valid context, use D plus the task suffix between
   C and R, an explicit runtime reminder and later non-assistant, non-result
   input. Repair dialogue stays in J. Force an override even if D was
   restored to the previous bytes. Stage the new publication, append the
   override or cursor, rename and append the confirmation before normal
   dispatch. Recorded intent governs interrupted publication. Confirmation
   completes local publication. The edit remains pending until the provider
   accepts it. [Protocol rejection](freehand.md#confirmation-and-rejection) retains only unchanged groups and new rows. [Crash cases](recovery.md) distinguish these boundaries.
6. **Limit.** At most three diagnostic turns per agent run. An unanswered
   proposal grants nothing. A later run gets a new budget. Provider retry
   policy, user-initiated new runs and normal Bash execution have their own
   limits. A model that always declines can never be forced to finish.

The suffix is composed from Pi's active projection. After R, a repair
assistant or tool row cannot become task evidence. A new user row survives.
A pending repair stops cache warming, side reads via
`she-pi.read-context.v1`, tree navigation and compaction. Switching sessions
leaves it attached to the original branch. A supported side reader must
honor a null view and never fall back to raw history. An explicit choice of
an earlier branch selects its own history. Deletion is scoped to the edited
view and descendants that inherit it. It cannot erase the journal, old
branches, traces or data already sent.

## Conditions for continuing

| Evidence | Action |
|---|---|
| Valid working content, authorized handles or supported local image | Normalize automatically, preserve the native suffix and publish. |
| Missing draft results, fully validated subtractive patch | Ask the model to decide whether the surviving calls can be forgotten. Revalidate before publishing. |
| Syntax or encoding damage, orphan result, unsupported block or oversized proposal | Offer a content-free diagnostic. No Bash command is authorized. Preserve the file for an explicit local repair. |
| Unreadable storage, missing D during repair, unknown cut, native orphan, failed persistence or conflicting publication | Withhold normal requests. Restore the matching bytes or resolve the conflict offline, then reload. Never select a competing version by timestamp. |
| Need to recover text that may have been intentionally deleted, or to disclose history to understand the task | During structural repair, the owner must decide what may be restored or sent. Automatic protocol rollback excludes deleted and changed groups. A task erased by the model may need to be restated. |

Suppose a process dies just before a payment, or immediately after payment
but before recording a result. Both journals can contain just the call.
Retrying can double the payment. Declaring success can also be wrong.
An independent receipt or an idempotency key is needed. A missing *native*
result gets an explicitly unknown runtime notice for pairing. A missing
*draft* result triggers no invented result. The runtime never replays the
command. This cannot constrain a later normal Bash command chosen by a
model or guarantee exactly-once external effects.

Operate with a single writer, trusted extensions, a trusted Bash environment
and physical models. A router that sees raw history before hooks, a plugin
which replaces payloads afterwards, independent access to the journal or
malicious Bash is outside this boundary. An external writer can still race
between the last check and rename. A valid but accidentally truncated array
is indistinguishable from intentional deletion. JSON uses JavaScript number
precision and duplicate-key semantics. The tests cover process kills, not
power-loss durability or filesystem corruption. No fsync guarantee is made.
Keep private recovery files secure. Never downgrade with R unresolved.

## Why use an isolated turn?

Run `node scripts/repair-prototypes.mjs`. The four disposable strategies
share nine inputs including the three-call cut, a partial group, an orphan,
bad syntax, a clear, a reorder, repeated failure, unreadable storage and
interrupted correction. Every case queues the same late input. The judge
checks pairing and counts late input, restored private markers and recast
fragments. A scripted oracle supplies a valid replacement after a diagnostic
when storage is readable.

| Prototype | Tasks resumed / 9 | Restored marker | Recast history | Extra oracle turns | Total mock JSON bytes |
|---|---:|---:|---:|---:|---:|
| Stop on error | 2 | 0 | 0 | 0 | 134 |
| Reuse the previous view | 8 | 6 | 0 | 0 | 2,894 |
| Render isolated protocol fragments as text | 7 | 0 | 5 | 0 | 1,745 |
| Withhold history and ask for repair | 8 | 0 | 0 | 8 | 1,358 |

These bytes describe the toy requests. The oracle has more authority than
production. Its results establish a tradeoff, not an autonomous success
rate. Reusing a previous view is cheap in state but undoes deletion intent.
Rendering fragments as prose widens the set of accepted edits at the cost
of reclassifying historical evidence as user content. A richer semantic
memory format could avoid protocol edges, but needs a conversion preserving
roles, media, signatures and precise arbitrary edits on both supported
SDKs. The tested renderer fails that requirement. This comparison cannot
rule out every future semantic format.

The selected design preserves free editing during normal work and adds
one durable boundary plus a temporary proposal. Runtime generation is
limited to structural correction. The proposal has no power to resurrect
a value. A first full prototype allowed general Bash during repair. An
independent counterexample repeated an effect, so the production check runs
**before** Bash. An opaque file move gave the model no way to assess the
contents. An explicit patch alone still drew requests for evidence.
The structural preview makes the exact loss inspectable without disclosure.
The model can decline. The system does not infer consent from silence.

## Reproducing the safety and progress checks

Use an isolated worktree. See [version setup](freehand.md) for Node,
Chromium and SDK requirements. The commands use the variables defined there.

```sh
npm run check:pi -- "$old"
npm run check:pi -- "$next"
node scripts/repair-mutants.mjs "$next"
SHE_PI_TEST_SWITCH_RACE=1 python3 -E scripts/check-tui.py "$(dirname "$next")/bundle/cli.js"
```

The final runs on Pi 1.11.0 and 1.12.0 each passed strict TypeScript,
121 tests via `npm test`, and six provider captures through the real CLI
in a PTY and print mode. Earlier runs included a Chromium scroll p95 miss
at 30 ms against a strict sub-30 ms check. The check was left intact. The
[separate cross-process test](recovery.md) passed 38 same-version trials on
each SDK and 27 forward upgrades, 103 distinct trials and 351 requests.
That includes 27 repair interruption cases. Old-extension to new-extension
recovery starts from d34db62. The new marker also has its own 1.11 writer
to 1.12 reader cases. Downgrade is outside this test.

- The minimal three-result regression in `tests/m1-ext.test.ts` makes real
  Bash calls under a loopback provider. It requires the diagnostic, resumed
  work, a second edit, reopen, random markers and an independent counter.
  On the old extension the first run stopped after two requests instead of
  five. A separate repeated-error case stopped after one instead of four.
- `tests/draft-properties.test.ts` constructs the expected view from bit
  masks without the production pairing algorithm. It compares the proposed
  bytes and independently applies every printed path for 512 generated
  combinations. On failure it reports a seed and reduces the group list.
  The mutation runner checks its clean control first. All six changes to
  command authorization, input carryover, privacy, generation, pairing and
  retry limits were detected. Breaking pair selection reduced seed 37 to
  one four-call group with mask 27.
- The seeded SDK list oracle independently tracks clear, reorder, duplication,
  cuts, summary replacement, late inputs, reload, reopen and failures.
  Compaction, overflow, concurrent edits, cancellation, branch changes,
  signatures, invalid encoding, side reads and adapter conversion also have
  focused scenarios. This is bounded testing. It does not enumerate their
  full Cartesian product or prove safety for arbitrary event schedules.
- Independent review also exercised 495 generated drafts with a separate
  patch evaluator, tampered results, a torn native omission during repair,
  optional legacy `isError`, a write during staging, numeric overflow and
  shutdown. Review was by separate Codex agents in the same model family.
  The counterexamples now have regressions. No independent proof of model
  intent, provider acceptance or universal crash consistency is claimed.

### A second failure found in the PTY

A deliberately early submit during `/new` sent old raw history to the
loopback server once in ten attempts on an intermediate build. The socket
probe could observe the old path disappearing before the replacement UI was
ready. A deterministic SDK test reproduced the fifth-request problem as a
third request in a smaller example. It disposes the old session, then sends
a late prompt through that same object.

In both SDKs, `core/agent-session-runtime.js` tears down the current session
before applying its replacement. In `core/agent-session.js` disposal
disconnects journal updates and invalidates the runner. A stale context
method such as `ctx.abort()` in `core/extensions/runner.js` throws. The runner
catches hook errors and keeps the original payload. The candidate rejects
stale input before starting a run and returns empty replacements even if
abort throws. The retired session cannot authorize a new tool. Six PTY
switch probes, three per version, passed with input sent as soon as the
old socket disappeared. They check for rejected input and retry it only
after determining the active session. In normal use **wait for the new
session indicator** and resend if the terminal reports a rejected input.
An unassigned keystroke cannot safely be routed across sessions. A host
that bypasses extension hooks entirely needs its own protection.

### Repeated recovery cost

Use a disposable HOME with the two environment paths set to private
directories and the SDK path made absolute before changing HOME.

```sh
for seed in 923 924 925 926 927; do
  scratch=$(mktemp -d)
  HOME="$scratch" PI_CODING_AGENT_DIR="$scratch/agent" PI_OFFLINE=1 \
    SHE_PI_PI_DIST="$next" FREEHAND_STEPS=240 FREEHAND_SEED="$seed" FREEHAND_PROFILE=1 \
    node --test --test-name-pattern="Seeded Pi repair sequences" tests/m1-ext.test.ts
done
```

All 1,200 transitions passed on Pi 1.12.0, including 296 reloads and 302
reopens. The timer wraps `session.prompt`, including HTTP to the loopback
provider and Bash when invoked. It excludes the test's own draft write,
reload and reopen. Nearest-rank p50/p95/p99 across these small drafts were
6.52/15.54/21.29 ms for 589 valid edits and 23.22/36.36/44.16 ms for 611
one-turn repairs. Median process CPU was 7.65 and 20.77 ms respectively.
The five journals reached 631,261–645,864 bytes, final drafts 539–848
bytes and process peak RSS 321–331 MiB rounded. The harness retains captured
requests. These are measurements of this harness and local environment.
[Performance comparison](repair-performance.md) includes native, baseline
and candidate runs, profiles, wire checks and regressions.

## Autonomous loop and negative results

The [experiment instructions](../scripts/repair-loop/README.md) run a
deterministic loopback provider first. All four fixture configurations passed
on the final candidate. The ordinary fake script made 11 requests including
a second process. The independent-counter variant made 12. This tests the
protocol, with no inference about model willingness.

The physical experiment used Pi 1.12.0 and `openai/gpt-6.2-sol` in a
disposable project with synthetic data. Pi recorded pre-transport payloads
and HTTP statuses. The exercise deliberately asked the model to remove a
recorded result through a fixture. It chose whether to approve the runtime
proposal, continue the assignment, inspect the working list and make a
second edit. The fixture constrained normal Bash for safety. It never
performed the repair or supplied the patch. No operator fixed the file,
reloaded or restarted the session between the error and completion.

| Project instructions | Extension index digest prefix | Approved / 3 | Entire loop / 3 | Requests by trial |
|---|---|---:|---:|---|
| Assignment in conversation, general fixture rules | c1b22a71 | 0 | 0 | 7, 7, 7 |
| Persistent deletion permission, `1` | c1b22a71 | 1 | 1 | 12, 7, 7 |
| Same permission after shutdown protection, `1` | 7c19490d | 0 | 0 | 7, 7, 7 |
| Persistent test goal, evidence criteria and delegation, `task` | 7c19490d | 3 | 2 | 12, 9, 12 |
| Same goal plus post-repair counter access, `receipt` | 7c19490d | 2 | 2 | 12, 12, 7 |

These are sequential, small engineering trials with evolving prompts,
not randomized estimates. The real case removed one result. The synthetic
SDK regression and private copy exercised three. The private case never
went to a provider. In all 15 trials above the effect counter, recorded
effect call and recorded result each counted one. All 132 statuses were
HTTP 200. A model asking for confirmation failed the completion criterion.
One model approved the patch but sought evidence that the effect had
occurred. This was a useful refusal. The last treatment gave the model a
read-only observation of the independent counter through the existing Bash
fixture. Two completions included the observed count. One model declined
before inspection. Neither the project instructions nor this fixture is
installed as a production default.

In the first completed receipt trial, the first deleted random marker
disappeared by request 4. The model ran the counted command and removed
its result. Request 7 contained the diagnostic and none of the three random
markers. The model printed the proposal. Request 8 restored the remaining
task and pending marker. Request 9 included the independent counter output.
The model completed the task, edited again, removed the second marker by
request 11 and reopened in a fresh process for request 12. The journal
retained the real effect result. The removed pair and approval call did
not reappear on subsequent requests. Pi reported 9,042 uncached input,
8,404 cache read, zero cache write and 268 output tokens, or USD 0.0216044.
The 15 displayed trials total USD 0.2256564 in Pi accounting. This excludes
earlier exploratory prototypes and is not an invoice.

The real assignment carried the pending marker before the cut. The SDK
tests separately inject new user messages **while repair is pending**.
An independent reviewer reconstructed the pre-edit publication from the
first `task` trial, applied both removals independently and matched the
normalized override, all six journaled actions, the one-line effect counter
and the final draft digest. The later fixture adds optional counter access.
The latest receipt trial manifests match the final harness and extension.

The on-host ignored evidence uses `.audit/{preview,delegated,closed,task,receipt}-real-{a,b,c}/`
in table order. Each contains isolated inputs, source hashes, actions,
status logs, session messages and payloads. `.audit/real-results.json` holds
the counts. Reproduction uses new paths, markers and paid model calls.
Review normal and failed samples together. The finding is narrow. Persistent
authority, a verifiable structural proposal and independent evidence can
support self-correction even when the affected history is withheld. They
cannot compel a model to agree or reconstruct an erased objective.
