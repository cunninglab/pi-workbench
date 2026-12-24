# Issue 001: Post-v1 A/B ablation of strict `bash`-only vs adding `pstack` 6 model tools

Status: Closed — Decision: Keep strict `bash`-only (2026-12-24 UTC)
Owner: Theory seat + User
Evidence: `/home/agent/Workspace/repos/cunninglab/harness-research/bridge/ablation-pstack/RESULT.md`

## Background

In `she-pi` v1, `pi-freehand-ext` strictly enforces `bash` as the sole model-declared tool (`tools: ["bash"]` + `before_provider_request` verification). Human-side Pi slash commands (`/pstack:*`, `/btw`, `/info`, `/websearch`) and status widgets continue to work, while the 6 model-callable tools registered by `pstack` (`agent`, `send_message`, `list_agents`, `stop_agent`, `ask_user_question`, `schedule_wakeup`) are hidden from the model.

## Falsifiable Question

On realistic multi-step engineering and research tasks under identical model, authorization, and total token/request budgets, does exposing `pstack`'s 6 model tools produce net positive value over strict `bash`-only (where the model uses plain text for user questions and `bash` CLI subprocesses such as `pi -p` / `codex exec` when delegation is needed)?

## Pre-Registered Experiment Design

- Arms:
  - Arm A (`bash_only`): `she-pi` v1 default (`["bash"]`).
  - Arm B (`bash_plus_pstack6`): `she-pi` v1 allowlisting `["bash", "agent", "send_message", "list_agents", "stop_agent", "ask_user_question", "schedule_wakeup"]`.
- Task pool: At least 6 paired real repository tasks covering (a) single-file focused fix, (b) multi-module investigation + parallel fan-out, (c) ambiguous requirement needing user clarification, (d) long-running verification.
- Primary metrics:
  1. Verified task pass rate on hidden/independent checks.
  2. Total requests, output tokens, cache hit rate, wall-clock latency.
  3. Forced human babysitting count and failure/hang count (e.g., orphaned child processes, deadlocks, ignored tool constraints).
  4. Prompt/tool-schema overhead and context bloat.
- Decision rule: Keep strict `bash`-only unless Arm B shows a reproducible net improvement in verified pass rate or human babysitting without regressing failure modes or prompt-cache efficiency.

## Resolution (2026-12-24 UTC)

- **Verdict**: Keep strict `bash`-only (`tools: ["bash"]`). Do not expose `pstack`'s 6 model tools.
- **Evidence**: See `/home/agent/Workspace/repos/cunninglab/harness-research/bridge/ablation-pstack/RESULT.md` (`PLAN.md`, `offline-matrix.json`, `results.jsonl`).
- **Key numbers (`openai/gpt-6.2-sol`, `medium`, 6 paired tasks T1–T6)**:
  - Verified pass rate: Arm A `4/6` (`26/30`) vs Arm B `4/6` (`26/30`), exact tie.
  - Exact full-tree subset (`T1 + T2 + T6`): Arm B spent **3.77x requests** (`98` vs `26`), **3.98x total tokens** (`3.01M` vs `0.76M`), and **1.64x wall-clock** (`509.2s` vs `309.9s`) for identical pass rates.
  - Timeouts: Arm B `3` (`T2-B`, `T3-B`, `T5-B`) vs Arm A `1` (`T5-A`). Zero orphan PIDs on either arm.
  - Tool utilization & Web GUI compatibility: 4 of 6 tools had `0` calls (`send_message`, `stop_agent`, `ask_user_question`, `schedule_wakeup`); `ask_user_question` and `schedule_wakeup` mechanically throw in `she-pi` headless Web GUI (`Spawner`); both `agent` calls in headless `T6-B` silently failed (`exit=0, no output`). Meanwhile Arm A autonomously built lightweight `pi -p --no-extensions --no-mcp` + `git worktree` + `trap` cleanup workflows over `bash` on T3, T4, and T5.
