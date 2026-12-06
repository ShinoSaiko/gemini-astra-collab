---
name: astra-collab
description: >-
  Orchestrate evidence-backed dual-model collaboration between Gemini (lead orchestrator
  and verifier in Antigravity) and OpenAI GPT-6.2 Astra / Sol via local Codex CLI
  (ChatGPT subscription quota). Use when running parallel dual-track builds, adversarial
  cross-model code/security reviews, deep debug escalation, formal math/algorithm
  verification, or when the user invokes /astra-collab or explicitly requests Astra/Codex.
---

# Gemini × GPT-6.2 Astra Collaboration Playbook

This playbook applies empirical multi-agent reliability practices (Single-Agent Default, Rationale-Isolated Review, Goal/Scope/Constraints/Done-When handoffs, and Centralized Verification) so dual-model work consistently **improves** quality rather than degrading it through context loss, sycophancy, or ping-pong overhead.

> **UI Visibility Requirement**: Before starting any collaboration workflow below, publish the plan via `update_steps`, and call `update_focus` right before each `astra_*` or `invoke_subagent` call.

## When NOT to Collaborate
Do **not** call Astra when:
- The work is sequential, tightly coupled, and already straightforward for Gemini (splitting sequential steps fragments reasoning and degrades accuracy).
- You are mid-exploration and do not yet know the suspect files, failure symptom, or concrete question (gather evidence first as Gemini, then escalate cleanly).
- The task is pure UI styling, prose formatting, simple scaffolding, or a quick single-file lookup.

## Tool Matrix (`astra-bridge`)

| Tool | Sandbox | Default Model / Effort | Use Case |
| :--- | :--- | :--- | :--- |
| `astra_consult` | `read-only` | `gpt-6.2-astra` / `high` | Direct technical analysis, math/proofs, algorithms, architecture tradeoffs, root-cause diagnosis |
| `astra_review` | `read-only` | `gpt-6.2-astra` / `high` | Direct rationale-isolated adversarial audit of uncommitted diffs, branch diffs, commits, or target paths |
| `astra_code_task` | `workspace-write` | `gpt-6.2-astra` / `xhigh` | Scoped backend/algorithm implementation, refactoring, or test-driven fix (`worktree: true` creates a bridge-managed Git worktree) |
| `astra_resume` | inherited / optional override | original session model & effort | Stateful follow-up on a prior `session_id` (enforces matching model & workspace cwd) |
| `astra_status` | local only (0 quota) | — | Fast health check: Codex CLI version, ChatGPT OAuth status, visible models |

---

## High-ROI Collaboration Patterns

### Pattern 1: Rationale-Isolated Adversarial Review (Direct Call — Highest ROI)
Use after Gemini implements non-trivial logic, concurrency, auth/security code, or risky refactors:

1. Finish implementation and run your own tests first so Astra audits working code rather than obvious syntax errors.
2. Call `astra_review` **directly** (do not relay through `astra-partner`): `scope: "uncommitted"` or `"branch"`, `reasoning_effort: "high"` (or `"xhigh"` for security/concurrency).
   - **Anti-sycophancy rule**: Pass specs, invariants, and edge cases in `instructions`—do **NOT** pass your own rationale, excuses, or "I think this is safe because..." framing.
3. Verify **every** finding you intend to report or act on against the actual `file:line` in the workspace before changing code.
4. Fix confirmed defects. If a finding rests on a disputed assumption, send **at most one** evidence-driven clarification via `astra_resume` (omit `model`/`reasoning_effort` to inherit); then Gemini adjudicates based on verified code/tests or records the disagreement explicitly.

### Pattern 2: Disjoint Parallel Dual-Track Build (`astra-partner` + Managed Worktree)
Use ONLY when a deliverable cleanly partitions into independent modules (e.g., Gemini owns frontend/UI/docs/browser verification; Astra owns an isolated algorithm, solver, or backend subsystem):

1. Write down the shared interface contract (types, schemas, function signatures, file ownership boundaries) first.
2. Invoke `astra-partner` via `invoke_subagent` with:
   - Exact `cwd`, verbatim Goal, exact file paths, explicit negative `constraints` (what NOT to touch), and runnable `verification_command`.
   - `worktree: true` inside Git repos whenever Gemini will edit files concurrently (the bridge creates a clean detached Git worktree from `HEAD` and returns its exact `worktree_path` + `base_commit`).
3. While `astra-partner` runs in the background, Gemini builds its disjoint track.
4. When `astra-partner` finishes, inspect the diff in the returned `worktree_path`, integrate verified changes, remove the temporary worktree, and run full integrated tests + browser checks as the centralized verifier.

### Pattern 3: Deep Debug Escalation (Direct Call — Avoid Ping-Pong Loops)
Use when a bug resists your first diagnosis, involves subtle race conditions, numerical instability, or cross-module state corruption:

1. Gemini gathers hard evidence first: exact failing command, verbatim error/stack trace, minimal reproducer, and exact suspect file paths.
2. Call `astra_consult` **directly** (`reasoning_effort: "xhigh"`) with a 4-part brief (**Goal / Scope & Inputs / Constraints / Expected Output**) and ask for root cause(s) anchored to `file:line` plus a concrete falsifiable check.
3. Verify Astra's diagnosis locally. Apply small surgical fixes directly as Gemini (avoiding an unnecessary write handoff), or delegate a complex multi-file fix + regression test loop to `astra_code_task` (`xhigh`).
4. **Loop cap**: Avoid >2 blind `astra_resume` turns on the same stuck symptom. If an approach stalls, inspect ground truth locally and reset assumptions with fresh evidence.

### Pattern 4: Formal Math, Algorithm & Research Verification (Direct Call)
Use for mathematical proofs, optimization formulations, numerical stability, or algorithmic complexity:

1. State the exact theorem, objective/constraints, notation, and domain assumptions in `astra_consult` (`reasoning_effort: "xhigh"`, or `"max"` for research-grade proofs).
2. For maximum rigor, either derive independently first and ask Astra to act as an adversarial referee hunting for edge-case counterexamples, OR let Astra derive while Gemini independently checks edge cases numerically via Python.
3. Gemini synthesizes verified results into clean prose, LaTeX, plots, or production code.

---

## Prompting GPT-6.2 Astra Effectively (Research-Backed)

1. **Use the 4-part technical brief**:
   - **Goal**: Behavioral outcome, not micromanaged step-by-step CoT instructions.
   - **Scope & Inputs**: Exact `cwd`, file paths, symbols, error logs, or specs (let Astra read files directly).
   - **Constraints**: Explicit negative boundaries (files not to touch, no new dependencies, reuse existing codebase patterns, no speculative abstractions).
   - **Done-When**: Runnable symptom-based verification command (e.g., failing regression test → passing test) rather than superficial string matching.
2. **Do NOT add blanket `"be concise"` instructions**: GPT-6.2 Astra is already highly concise by default; extra brevity constraints cause it to drop crucial proof steps, caveats, and edge cases. Specify the **audience** and **required evidence** instead.
3. **Preserve session model & effort on `astra_resume`**: Omit `model` and `reasoning_effort` on resume so the bridge automatically inherits the original session's settings and preserves GPT-6.2's reasoning chain and prompt cache.
4. **Right-size reasoning effort**:
   - `gpt-6.2-sol` (`medium`/`high`): bounded sanity checks or lightweight second opinions.
   - `gpt-6.2-astra` (`medium`/`high`): bounded surveys, standard architecture consults, normal code reviews.
   - `gpt-6.2-astra` (`xhigh`): multi-system bugs, security/concurrency reviews, complex algorithms, delegated `astra_code_task`.
   - `gpt-6.2-astra` (`max`/`ultra`): reserved for extreme proofs or deeply tangled multi-service failures (longer latency).

---

## Troubleshooting

- **Auth / login error**: Call `astra_status`. If expired, ask the user to run `codex login` in a terminal.
- **Timeout on `max`/`ultra`**: Narrow the scope, drop to `xhigh`, or raise `timeout_seconds` (up to `1500`; host MCP timeout is `1800`s to guarantee clean response delivery).
- **Worktree error**: `worktree: true` requires a Git repo with at least one commit (`HEAD`); for non-Git directories, omit `worktree` and enforce disjoint paths via `constraints`.
