# Model repair experiment

Run from the repository root. Use new absolute output paths without spaces.
The fake endpoint is local. The optional live run sends synthetic data to the
selected physical model and can incur charges. It uses Pi's read-only credential
storage. Refreshing expired credentials is outside this experiment.

```sh
sdk="$HOME/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
ext="$PWD/packages/pi-freehand-ext/src/index.ts"
out=$(mktemp -d)
node scripts/repair-loop/fake.mjs "$sdk" "$ext" "$out/fake"
node scripts/repair-loop/summarize.mjs "$out/fake"
FREEHAND_DELEGATED=1 bash scripts/repair-loop/live.sh "$sdk" "$ext" \
  "$HOME/.pi/agent/auth.json" openai gpt-6.2-sol "$out/live"
node scripts/repair-loop/summarize.mjs "$out/live/session"
```

The default exercise asks the model to fix its edit as part of the task.
`FREEHAND_DELEGATED=1` also grants explicit permission in the isolated
project instructions to remove unmatched calls and rows emptied by that removal.
This permission survives the loss of task context. Neither variant supplies a
solution in the task. The runtime offers a checked patch. The model can decline.
A declined patch fails the end-to-end assertion. Keep the failed sample.

Pi loads only the test wrapper and synthetic project instructions.
The experiment restricts normal Bash to a few fixed fixture commands.
The model runs a counted effect and chooses the command that removes its
recorded result. During repair a second guard permits only the proposed
literal printf. The production gate is tested independently in m1-ext.test.ts.
The model must finish the task and perform another deletion before a second
process opens the journal. Inspect payloads.jsonl, status.jsonl, edits.jsonl,
actions.jsonl, effect.count and the journal in the private output directory.
The summary counts real journal effects and verifies the repair call ID never
appears on the wire. Session payloads come from Pi's request hook.
HTTP status and Pi token accounting are separate observations.

Two further treatments keep a synthetic test objective in the **isolated**
project instructions. Run each with a fresh output directory. Set the
environment variable on the fake or live command.

- `FREEHAND_DELEGATED=task` identifies the intentional removal of a recorded
  result, delegates working-memory changes, describes when to seek help,
  and asks for an independent decision from the preview. It supplies no
  command, patch, file coordinates or canary values.
- `FREEHAND_DELEGATED=receipt` adds a read-only count to `fixture.py inspect`
  and requires the model to check that counter after repair. The judge
  requires a new tool output showing the separate recorded count before
  accepting completion. The synthetic Bash fixture owns the counter. Its
  value comes from the file, never from the draft.

The experiment cannot establish success for unprompted mistakes or unrestricted
shell commands. The live model chooses whether to accept the diagnostic,
how to proceed and which row to drop next. The assignment makes the broken
edit deliberate. Production has no fixture command, fixed objective, receipt
access or project-level delegation installed by this experiment.
