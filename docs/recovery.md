# Pi upgrade and transcript recovery check

Run this gate with the previous deployed extension, the candidate extension and
the Pi SDK distributions in ascending release order. Use each distribution's
absolute `dist/index.js` path. Pin and install candidate Pi in a separate
directory. The gate creates its own persistent sessions, provider and agent
directories on loopback. Run it outside concurrent performance measurements.

For example, from a candidate worktree on the host with Pi 1.11.0 and 1.12.0
already installed:

```sh
experiment=$(mktemp -d)
mkdir "$experiment/previous"
git archive d061f90 extensions/freehand internal/live-protocol | tar -x -C "$experiment/previous"
previous=extensions/freehand/src/index.ts
entry=extensions/freehand/src/index.ts
releases="$HOME/.pi/agent/install/releases"
node scripts/recovery.mjs "$experiment/results" "$experiment/previous/$previous" "$PWD/$entry" \
  "$releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js" \
  "$releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
```

Replace the Git revision and SDK paths at your next upgrade. The results
directory must be new. The command exits nonzero on a failed scenario. Set
`RECOVERY_CASE` to a regular expression against scenario labels to reproduce
a subset. Labels include both version indexes, both version names, the
extension combination and the failure boundary. Input hashes, Node version,
OS version and the scenario filter are recorded in `environment.json`.

A pending legacy array has no `base_rev`. The fixture requires automatic
[import](freehand.md#legacy-drafts) when the previous publication and its
receipt establish a unique boundary. The worker checks the backup bytes and
the next request. A conflicting draft blocks transport until local resolution.
Keep the session journal and its `.freehand/<id>/` directory together.

## What the experiment exercises

Every trial starts a fresh process with an explicit extension and a persistent
Pi SessionManager. The loopback OpenAI Completions endpoint scripts a text
reply followed by one Bash tool call. Bash atomically replaces the working
transcript, appends to a side-effect file and emits a token identifying its
result. The parent verifies the raw provider request on a new process using
the original files in place. It snapshots the files without replacing them
because the draft generation includes filesystem metadata.

| Boundary | Required outcome |
| --- | --- |
| Clean quit after the edited request | The edited prefix, recorded Bash result and committed provider reply survive. |
| Before Bash result append | The observed effect remains unique. A paired result explicitly reports the outcome unknown. The journal has no recorded Bash result. |
| After override append | Pi completes publication from the confirmed bytes or from the consumed draft generation. |
| After rename | Pi recovers from the complete on-disk draft with the confirmation still pending. |
| After confirmation append | Pi uses the confirmed draft when reopening. |
| Partial append of result, override or confirmation | Pi can continue from complete entries and an intact draft. A missing tool result follows the unknown-outcome rule. |
| Changed file between append and reopening | The first reopen sends zero requests and gives a recoverable diagnostic. Moving the conflicting draft aside allows recovery from the journal. |
| Interruption between native omissions during Pi length recovery | The first reopen sends zero requests and reports the unpaired tool result. An explicit whole-view draft replacement after opening permits a paired request and preserves the native journal. Bash never runs. |
| Idle SDK reload with a pending edit | An anchored legacy array migrates once and the next request retains the earlier reply. |
| Migration interrupted after override append or work file rename | Reopen keeps the original backup, includes the edit and recorded result once, and never replays Bash. |

The worker wraps the filesystem calls in the child process and uses
`SIGKILL` once the target call reaches the boundary. Partial append cases
write the first half of the actual append buffer and then kill the process.
Each cut verifies the resulting journal state. A missing signal or cut is a
test failure. If Pi changes its append mechanism, inspect the storage
implementation and verify that the injection still targets the named boundary.

The parent verifies one Bash effect, one call and matching result, absence of
deleted and conflicted text, a Bash-only tool list, and preservation of the
edited prefix. The upgrade combinations cover old→old, old→candidate and
candidate→candidate for each Pi version, plus forward Pi upgrades with and
without an extension upgrade. Downgrades are outside the matrix.

## Repair cuts

The candidate also runs nine repair cases per SDK pair. Filter with
`RECOVERY_CASE=_repair_`. The provider observes a separate structural diagnostic.
It approves by printing the proposed patch through Bash. The original task writes
one effect. Each case checks the raw normal continuation and the repair request.

The cuts occur before, halfway through and after the repair marker append, before
and after replacing the damaged draft, after recording the Bash result, after
the override, after publication rename and after confirmation. An interrupted
temporary write can leave an unused private file. A kill before replacement
requires another decision. A kill after replacement needs no repeat even if
the journal lacks the last Bash result. Never replay the effect.

## Evidence and scope

On 2026-12-27 the [repair candidate](repair.md) passed 103 distinct trials
on Node 26.13.1. Each same-version SDK pair passed 38 trials and logged 129
requests. Forward upgrade passed 27 trials and logged 93 requests. The
local records in `.audit/closed-11/`, `.audit/closed-12/` and
`.audit/closed-forward/` contain the source digests, cuts, wires and
summaries. The result includes both d34db62 and candidate writers.

The archived candidate at `d431f63` passed 76 of 76 scenarios on Node
26.13.1 and captured 240 request bodies. There were 29 scenarios for each
same-version SDK and 18 for 1.11.0 → 1.12.0. The host's local audit artifacts
are under `../harness-research/.audit/freehand26/recovery/matrix-d431f63/`.
That archived run split the same cases across three independent directories
(`same11`, `same12` and `forward`). Each has its own `environment.json`.
The combined summary requires 76 distinct passing labels. Two prior
runs also passed in `matrix-573c9ed/` and `matrix-b7b2ffa/`.
The baseline's failing double-interruption run is under `native-cut/` in
the same recovery directory.

Each scenario retains the raw request bodies, child logs, cut marker, Bash
effect when present, and pre- and post-recovery journal and transcript copies.
The `native-split` case first kills Pi after a truncated call produces a
synthetic failure result. On the next start it kills Pi after length recovery
logs omission of the assistant message. The baseline then sent a tool result
without a matching call. The candidate must stop locally and accept an
explicit replacement through session open. The final request contains the
repaired view and the resume prompt, and the journal retains the original
result for inspection. The file
`summary.json` lists individual outcomes and request counts. All data in this
gate is synthetic.

Both installed SDKs, 1.11.0 and 1.12.0, have identical `session-manager.js`
bytes. The baseline half-write experiment exercised both implementations.
Pi skips malformed trailing JSON and adds a newline during session open,
leaving the partial record in the physical journal. The extension then
uses the intact working draft and complete journal entries to recover.
This check covers process termination and short writes with the filesystem
still available. Host power loss, loss of both artifacts and concurrent
session writers require different fault models. The endpoint exercises a
single adapter and model. Run the main tests and CLI/TUI integration
checks as separate upgrade gates.
