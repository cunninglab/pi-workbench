# Issue 001: Post-v1 A/B ablation of strict `bash`-only vs adding `pstack` 6 model tools

Status: Open (scheduled immediately after v1 daily-driver `she-pi` ships)
Owner: Theory seat + User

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
