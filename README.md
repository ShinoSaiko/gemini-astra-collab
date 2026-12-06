<div align="center">
  <img src="assets/logo.svg" alt="Codex Astra Collab Logo" width="88" height="88" />
  <h1>Gemini × GPT-6.2 Astra Collab</h1>
  <p>
    <strong>Orchestrate OpenAI GPT-6.2 Astra &amp; Sol directly inside Google Antigravity using your existing ChatGPT subscription quota.</strong>
  </p>
  <p>
    <a href="README_ZH.md">中文文档 (README_ZH.md)</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#mcp-tools">MCP Tools</a> ·
    <a href="#division-of-labor">Division of Labor</a> ·
    <a href="#troubleshooting">Troubleshooting</a>
  </p>
</div>

---

## Why This Plugin?

Google Antigravity natively runs **Gemini 4** (Neon / Carbon / Hydrogen) and Claude models, while developers with a **ChatGPT Plus / Pro / Business** subscription often have generous **GPT-6.2 Astra** & **GPT-6.2 Sol** quota available via Codex CLI.

Instead of switching windows or copy-pasting code between tools, **Codex Astra Collab** bridges both models inside Antigravity so each handles what it does best:

- **Gemini (Lead Orchestrator)**: Full-repo context ingestion, rapid scaffolding, frontend UI & visual verification in Antigravity's built-in browser, multimodal files (PDFs, images, LaTeX), and end-to-end integration.
- **GPT-6.2 Astra (Deep Specialist)**: Complex algorithms, formal math & optimization, stubborn cross-module/concurrency root-cause debugging, strict backend architecture, security audits, and adversarial code review.

---

## Architecture

```text
Antigravity (Gemini Lead Orchestrator)
 ├── Always-On Routing Rules (rules/AGENTS.md)
 ├── Collaboration Playbook (/astra-collab)
 ├── Parallel Background Subagent (agents/astra-partner.md)
 └── Zero-Dependency Stdio MCP Bridge (scripts/codex-astra-mcp.mjs)
       └── Native `codex exec` / `codex exec resume` (--ignore-user-config)
             └── Your ChatGPT Subscription OAuth Session (No API Key needed)
```

### Key Design Highlights

1. **Anti-Degradation Prompting (Research-Backed)**: Built around *Single-Agent Default* (avoids the 39%–70% sequential-reasoning penalty from over-delegation), *Rationale-Isolated Adversarial Review* (anti-sycophancy), *GPT-6.2 Non-Truncated Handoffs*, and *Centralized Verification* by Gemini.
2. **Zero Dependencies & Safe Process Handling**: Pure Node.js (`>=20`) ESM Stdio MCP server (`scripts/codex-astra-mcp.mjs`) with `shell: false`, streaming JSONL parsing, bounded stderr tails, `EPIPE` guards, and full process-tree cleanup.
3. **ChatGPT OAuth Quota Reuse**: Runs `codex exec` with `--ignore-user-config` and strips `CODEX_API_KEY`/`OPENAI_API_KEY` so it uses your `codex login` ChatGPT subscription without colliding with Codex Desktop plugins or hooks.
4. **Persistent Session Continuity**: Persists verified `session_id -> { model, effort, cwd, sandbox }` across MCP restarts and rejects model/workspace mismatches on `astra_resume` so GPT-6.2 never drops its reasoning chain.
5. **Bridge-Managed Git Worktrees & Zero-Distortion Parallel Relay**: `worktree: true` creates an isolated detached Git worktree (compatible with `--ignore-user-config`) and returns the exact `worktree_path` + `base_commit`; `astra-partner` is reserved strictly for disjoint background tracks and returns Astra's verbatim results.

---

## Division of Labor

| Task Type | Primary Owner | Tool / Mode | Default Effort |
| :--- | :--- | :--- | :--- |
| Repo exploration, scaffolding, frontend UI, browser testing, docs | **Gemini** | Native Antigravity tools | — |
| Complex algorithms, math proofs, optimization | **GPT-6.2 Astra** | `astra_consult` (`read-only`) | `xhigh` / `max` |
| Stubborn / concurrency / cross-module root-cause debugging | **GPT-6.2 Astra** | `astra_consult` or `astra_code_task` | `xhigh` |
| Security & code review before merge | **GPT-6.2 Astra** | `astra_review` (`read-only`) | `high` / `xhigh` |
| Scoped backend/algorithm implementation + test loop | **GPT-6.2 Astra** | `astra_code_task` (`workspace-write`) | `xhigh` |
| Lightweight checks / fast second opinions | **GPT-6.2 Sol** | `astra_consult` (`model: "gpt-6.2-sol"`) | `medium` / `high` |

---

## MCP Tools

The bundled MCP server (`codex-astra-collab_astra-bridge`) exposes 5 tools:

| Tool | Sandbox | Description |
| :--- | :--- | :--- |
| `astra_consult` | `read-only` | Read-only technical consultation, math/algorithm verification, architecture & root-cause analysis. Returns `session_id`. |
| `astra_review` | `read-only` | Independent audit of `uncommitted` changes, `branch` diff, `commit`, or explicit `paths`. |
| `astra_code_task` | `workspace-write` | Delegated coding, refactoring, or bugfix task with optional `constraints`, `verification_command`, and `worktree: true`. |
| `astra_resume` | inherited / optional override | Continue an existing Astra session by `session_id` with full cached context. |
| `astra_status` | local only (0 quota) | Check Codex CLI version, ChatGPT OAuth status, resolved binary, and visible models. |

---

## Prerequisites

1. **Google Antigravity** (App, IDE, or `agy` CLI).
2. **OpenAI Codex CLI** (`>= 0.166.0`) installed and logged in with your ChatGPT account:
   ```bash
   npm install -g @openai/codex
   codex login
   codex login status   # Should print: Logged in using ChatGPT
   ```
3. **Node.js `>= 20`** available on `PATH`.

---

## Installation

Clone this repository and install it as an Antigravity plugin:

```bash
git clone https://github.com/ShinoSaiko/gemini-astra-collab.git
agy plugin validate --strict ./gemini-astra-collab
agy plugin install ./gemini-astra-collab
```

Verify installation:

```bash
agy plugin list
```

Then start a **new conversation** in Antigravity so the MCP server (`codex-astra-collab_astra-bridge`), routing rules, `/astra-collab` skill, and `astra-partner` subagent are loaded.

### Optional: Auto-Approve Bridge Tools

On first invocation, Antigravity will ask for permission to run `astra_*` MCP tools. Click **Always allow** (or allow `mcp(codex-astra-collab_astra-bridge/*)` in Antigravity Settings) for seamless automatic collaboration.

---

## Usage Examples

- **Automatic routing** (via `rules/AGENTS.md`):
  > "Debug this race condition in the worker queue and audit the locking logic."
- **Explicit parallel build** (via `/astra-collab` + `astra-partner`):
  > "Use `/astra-collab`: have Astra implement and unit-test the solver module in `src/solver/`, while you build the interactive UI."
- **Cross-model adversarial review**:
  > "Let GPT-6.2 Astra review my uncommitted changes for security and edge cases."
- **Health check (0 quota)**:
  > "Check GPT-6.2 Astra connection status and available models."

---

## Plugin Structure

```text
gemini-astra-collab/
├── plugin.json                    # Antigravity plugin manifest
├── mcp_config.json                # Stdio MCP config (900s timeout, eager core tools)
├── scripts/
│   └── codex-astra-mcp.mjs        # Zero-dependency Node.js MCP bridge
├── rules/
│   └── AGENTS.md                  # Always-on division of labor & safety rules
├── skills/
│   └── astra-collab/
│       └── SKILL.md               # /astra-collab orchestration playbook
├── agents/
│   └── astra-partner.md           # Parallel background delegation subagent
├── assets/
│   └── logo.svg                   # Plugin icon
├── LICENSE                        # MIT License
├── README.md                      # English documentation
└── README_ZH.md                   # Chinese documentation
```

---

## Troubleshooting

- **`Not logged in` / auth errors**: Run `codex login` in your terminal to refresh your ChatGPT OAuth session, then verify with `astra_status`.
- **Timeout on `max` / `ultra` reasoning**: Scope the prompt more tightly, use `reasoning_effort: "xhigh"`, or pass a higher `timeout_seconds` (up to `1800`).
- **`worktree=true` fails**: `worktree: true` requires `cwd` to be inside a Git repository. For non-Git directories, omit `worktree` and specify disjoint file boundaries via `constraints`.

---

## License

[MIT](LICENSE)
