---
name: astra-collab
description: >-
  Orchestrate dual-model collaboration between Gemini (lead orchestrator in Antigravity)
  and OpenAI GPT-6.2 Astra (via local Codex CLI using the user's ChatGPT subscription quota).
  Use when running structured dual-model workflows: parallel frontend+backend builds,
  cross-model code/security reviews, deep root-cause debugging escalation, mathematical or
  algorithmic verification, or when the user explicitly invokes /astra-collab or asks Astra to help.
---

# Gemini × GPT-6.2 Astra Collaboration Playbook

This skill defines concrete, repeatable orchestration patterns for pairing **Gemini** (Antigravity lead orchestrator) with **GPT-6.2 Astra** (accessed through the `astra-bridge` MCP server on the user's ChatGPT subscription).

## Available MCP Tools (`astra-bridge`)

| Tool | Sandbox | Default Model / Effort | Primary Use |
| :--- | :--- | :--- | :--- |
| `astra_consult` | `read-only` | `gpt-6.2-astra` / `high` | Deep reasoning, algorithms, math/proofs, architecture tradeoffs, root-cause debugging |
| `astra_review` | `read-only` | `gpt-6.2-astra` / `high` | Independent audit of uncommitted changes, branch diffs, commits, or target files |
| `astra_code_task` | `workspace-write` | `gpt-6.2-astra` / `xhigh` | Delegated backend/algorithm implementation, complex refactoring, and test-driven bugfixes (supports `worktree: true`) |
| `astra_resume` | inherited / optional override | `gpt-6.2-astra` / `high` | Stateful multi-turn follow-up using a previous `session_id` |
| `astra_status` | local only (0 quota) | — | Health check: Codex CLI version, ChatGPT OAuth status, visible models |

---

## Core Collaboration Patterns

> **UI Visibility Requirement**: In every pattern below, call `update_steps` upfront to show the full Gemini + Astra plan in Antigravity's checklist, and update `update_focus` right before each `astra_*` / `invoke_subagent` call so the user sees live progress while Astra runs.

### Pattern 1: Parallel Dual-Track Build (Fastest End-to-End)
Use when a feature cleanly splits into a **Gemini track** (UI/UX, frontend, docs, browser testing, glue code) and an **Astra track** (core algorithm, math engine, state machine, complex backend logic):

1. Define the shared interface/contract upfront (types, function signatures, API schema, file boundaries).
2. Spawn `astra-partner` via `invoke_subagent` with:
   - Exact `cwd`, target files, and strict `constraints` (disjoint files or `worktree: true` in Git repos).
   - Required `verification_command` (unit tests / typecheck).
   - Recommended `reasoning_effort: "xhigh"`.
3. While `astra-partner` works in the background, Gemini builds the frontend/UI, wiring, or documentation.
4. When `astra-partner` reports back, inspect its changes (or merge from its worktree), run integrated end-to-end tests + browser verification, and deliver a unified summary.

### Pattern 2: Cross-Model Adversarial Review (Highest Reliability)
Use for critical code changes, security-sensitive logic, concurrency, or subtle data migrations:

1. Gemini implements the feature/fix and runs initial tests.
2. Call `astra_review` (`scope: "uncommitted"` or `"branch"`, `reasoning_effort: "high"` or `"xhigh"` for security/concurrency).
3. Triage Astra's findings critically—verify each reported `file:line` claim against the actual codebase (never apply review suggestions blindly).
4. Fix confirmed Critical/High issues; if a point is debatable, challenge Astra using `astra_resume` with the same `session_id` until both models converge.

### Pattern 3: Deep Debug Escalation
Use when a bug resists first-pass diagnosis, involves race conditions, compiler/runtime quirks, or spans multiple modules:

1. Gemini gathers concrete evidence first: exact error trace, reproduction command, git context, and suspect file paths.
2. Call `astra_consult` with `reasoning_effort: "xhigh"`, giving the minimal reproduction + suspect paths (let Astra read files in `cwd` directly).
3. Either apply the verified fix yourself (for small surgical edits) or delegate a full fix+test loop to `astra_code_task` (`reasoning_effort: "xhigh"`), then verify the test suite passes.

### Pattern 4: Formal Math / Algorithm / Research Verification
Use for optimization models, matrix/numerical analysis, proofs, or paper algorithms:

1. Ask Astra (`astra_consult`, `reasoning_effort: "xhigh"`, or `"max"` for hard proofs) to derive, verify edge conditions, check complexity/stability, or hunt for counterexamples.
2. If you want cross-check rigor, derive independently as Gemini first, then send your derivation to Astra asking it to act as an adversarial referee trying to break each step.
3. Gemini synthesizes the verified result into clean prose, LaTeX, charts, or implementation code.

---

## Prompting Best Practices for Astra

- **Always pass `cwd`**: Point `cwd` to the exact project root so Astra can inspect files and run read-only commands directly.
- **Pass paths, not walls of text**: Reference exact file paths and symbol names instead of copying entire files into `prompt`.
- **Specify acceptance criteria**: State what "done" looks like (invariants, edge cases, exact test command).
- **Preserve `session_id`**: Always reuse `astra_resume` when continuing the same investigation or review thread—it keeps Astra's cached context warm and avoids redundant token spend.
- **Right-size reasoning effort**:
  - `gpt-6.2-sol` (`medium`/`high`): fast sanity checks, repetitive file reviews.
  - `gpt-6.2-astra` (`high`): general architecture consults & standard code reviews.
  - `gpt-6.2-astra` (`xhigh`): complex algorithms, deep debugging, security audits, heavy implementation.
  - `gpt-6.2-astra` (`max`/`ultra`): reserved for extreme mathematical proofs or exceptionally hard multi-system bugs (expect longer latency).

---

## Troubleshooting

- **Auth / login error**: Call `astra_status`. If not logged in to ChatGPT, tell the user to run `codex login` in a terminal to refresh their ChatGPT OAuth session.
- **Timeout on `max`/`ultra`**: Retry with a narrower scoped prompt or `reasoning_effort: "xhigh"`, or increase `timeout_seconds` (up to `1800` on the tool call; MCP server config allows `900`s by default).
- **Worktree error**: `worktree: true` only works inside a Git repository. For non-Git folders, omit `worktree` and enforce disjoint file boundaries via `constraints`.
