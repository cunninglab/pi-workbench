# Freehand acceptance contract · 2026-12-26

Baseline is 9bbd62f (production source 8481c46). Test against real Pi with one
writer, local physical models, an isolated home, synthetic sessions and no
service. A smaller implementation that loses any of these properties fails.

* Pi owns the conversation tree, tool execution, durable messages, receipts,
  provider conversion and summary generation. Freehand owns a replaceable
  working prefix, a single Bash loadout, a prompt and per-run decorations.
  The terminal works without the Hub. The bridge and recorder observe it.
* Start or reload binds one owner, restores the active branch and reconciles
  disk before a send. A request consumes the last published file plus only
  subsequent native messages. A validated edit supersedes the prefix even on
  HTTP failure. Persist intent, atomically replace the file, then confirm.
  A missing file on reopen can restore only journaled content. A conflict,
  incomplete initialization or invalid input must stop before transport.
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
