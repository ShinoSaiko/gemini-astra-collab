#!/usr/bin/env node
/**
 * Zero-dependency Stdio MCP Server bridging Antigravity (Gemini)
 * with OpenAI GPT-6.2 Astra / Sol via local Codex CLI (ChatGPT subscription OAuth).
 *
 * Transport: JSON-RPC 2.0 over newline-delimited stdin/stdout (MCP stdio).
 * All diagnostics go strictly to stderr.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const SERVER_INFO = {
  name: 'codex-astra-bridge',
  version: '1.0.0',
};

const SERVER_INSTRUCTIONS = [
  'Bridge to OpenAI GPT-6.2 Astra and GPT-6.2 Sol via local Codex CLI using the user\'s ChatGPT subscription quota.',
  'Use astra_consult for read-only deep reasoning, math, algorithms, architecture, and root-cause debugging.',
  'Use astra_review for read-only code, diff, and security audits.',
  'Use astra_code_task when delegating end-to-end coding/refactoring/bugfix work inside a workspace (supports git worktree isolation).',
  'Use astra_resume with a returned session_id for multi-turn follow-ups without re-sending context.',
  'Use astra_status for a zero-quota local health and login check.',
].join(' ');

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DEFAULT_MODEL = process.env.ASTRA_DEFAULT_MODEL || 'gpt-6.2-astra';
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 1800;

/** Track active child processes by JSON-RPC request id for cancellation support */
const activeChildren = new Map();

function logErr(...args) {
  process.stderr.write(`[codex-astra-mcp] ${args.join(' ')}\n`);
}

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: '2.0', id, error: err });
}

/**
 * Resolve the cleanest executable for Codex CLI without relying on cmd.exe shell quoting.
 * Prefers native vendor codex.exe on Windows, falls back to node + codex.js, then PATH `codex`.
 */
function resolveCodexInvocation() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return { command: process.env.CODEX_BIN, prefixArgs: [], resolvedBy: 'CODEX_BIN' };
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const npmPkg = path.join(appData, 'npm', 'node_modules', '@openai', 'codex');
    const archCandidates = [
      path.join(npmPkg, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(npmPkg, 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe'),
    ];
    for (const candidate of archCandidates) {
      if (fs.existsSync(candidate)) {
        return { command: candidate, prefixArgs: [], resolvedBy: 'npm-native-exe' };
      }
    }

    const codexJs = path.join(npmPkg, 'bin', 'codex.js');
    if (fs.existsSync(codexJs)) {
      return { command: process.execPath, prefixArgs: [codexJs], resolvedBy: 'npm-codex-js' };
    }

    return { command: 'codex.cmd', prefixArgs: [], resolvedBy: 'path-cmd', shell: true };
  }

  return { command: 'codex', prefixArgs: [], resolvedBy: 'path' };
}

function validateEffort(effort, fallback) {
  if (!effort) return fallback;
  const normalized = String(effort).trim().toLowerCase();
  if (!VALID_EFFORTS.has(normalized)) {
    throw new Error(`Invalid reasoning_effort "${effort}". Allowed: ${[...VALID_EFFORTS].join(', ')}`);
  }
  return normalized;
}

function resolveWorkingDir(cwd) {
  const dir = cwd ? path.resolve(String(cwd)) : process.cwd();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${dir}`);
  }
  return dir;
}

function isGitRepo(dir) {
  try {
    const res = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    return res.status === 0 && res.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function clampTimeout(sec, fallback = DEFAULT_TIMEOUT_SEC) {
  const val = Number(sec);
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return Math.min(Math.max(Math.round(val), 15), MAX_TIMEOUT_SEC);
}

/**
 * Parse JSONL events emitted by `codex exec --json`.
 */
function parseCodexJsonl(rawStdout) {
  let sessionId = null;
  let usage = null;
  const messages = [];
  const fileChanges = [];
  const commands = [];
  const errors = [];

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;

    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    if (ev.type === 'thread.started' && ev.thread_id) {
      sessionId = ev.thread_id;
    } else if (ev.type === 'turn.completed' && ev.usage) {
      usage = ev.usage;
    } else if (ev.type === 'error' && ev.message) {
      errors.push(String(ev.message));
    } else if (ev.type === 'turn.failed' && ev.error) {
      errors.push(typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error));
    } else if (ev.type === 'item.completed' && ev.item) {
      const item = ev.item;
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        messages.push(item.text.trim());
      } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          if (ch && ch.path) fileChanges.push(`${ch.kind || 'edit'}: ${ch.path}`);
        }
      } else if (item.type === 'command_execution' && item.command) {
        const status = item.exit_code !== undefined ? `exit=${item.exit_code}` : item.status || 'done';
        commands.push(`\`${String(item.command).slice(0, 120)}\` (${status})`);
      }
    }
  }

  return { sessionId, usage, messages, fileChanges, commands, errors };
}

/**
 * Run a Codex CLI command asynchronously, passing prompt via stdin.
 */
function runCodexExec({
  requestId,
  codexArgs,
  prompt,
  cwd,
  timeoutSeconds,
  outputLastMessageFile,
}) {
  return new Promise((resolve, reject) => {
    const inv = resolveCodexInvocation();
    const fullArgs = [...inv.prefixArgs, ...codexArgs];
    const startMs = Date.now();

    const child = spawn(inv.command, fullArgs, {
      cwd,
      windowsHide: true,
      shell: Boolean(inv.shell),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NO_COLOR: '1',
      },
    });

    if (requestId !== undefined) {
      activeChildren.set(String(requestId), child);
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 3000);
      } catch {
        // ignore
      }
    }, timeoutSeconds * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (requestId !== undefined) activeChildren.delete(String(requestId));
      reject(new Error(`Failed to launch Codex CLI (${inv.command}): ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (requestId !== undefined) activeChildren.delete(String(requestId));
      const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);

      let lastMessageFromFile = '';
      if (outputLastMessageFile && fs.existsSync(outputLastMessageFile)) {
        try {
          lastMessageFromFile = fs.readFileSync(outputLastMessageFile, 'utf8').trim();
        } catch {
          // ignore
        }
      }

      resolve({
        code,
        timedOut,
        elapsedSec,
        stdout,
        stderr: stderr.trim(),
        lastMessageFromFile,
      });
    });

    // Write UTF-8 prompt to stdin and close
    child.stdin.end(prompt, 'utf8');
  });
}

function formatResultText({
  model,
  effort,
  sandbox,
  parsed,
  lastMessageFromFile,
  elapsedSec,
  extraMeta = [],
}) {
  const parts = [];
  const meta = [
    `model=${model}`,
    `effort=${effort}`,
    sandbox ? `sandbox=${sandbox}` : null,
    parsed.sessionId ? `session_id=${parsed.sessionId}` : null,
    `elapsed=${elapsedSec}s`,
    ...extraMeta,
  ].filter(Boolean);

  if (parsed.usage) {
    const u = parsed.usage;
    const cached = u.cached_input_tokens ? ` (cached ${u.cached_input_tokens})` : '';
    const reasoning = u.reasoning_output_tokens ? ` reasoning=${u.reasoning_output_tokens}` : '';
    meta.push(`tokens: in=${u.input_tokens ?? '?'}${cached} out=${u.output_tokens ?? '?'}${reasoning}`);
  }

  parts.push(`[Codex Bridge | ${meta.join(' | ')}]`);

  if (parsed.fileChanges.length > 0) {
    const uniqueFiles = [...new Set(parsed.fileChanges)];
    parts.push(`\n**Files touched by Astra (${uniqueFiles.length})**:\n${uniqueFiles.map((f) => `- ${f}`).join('\n')}`);
  }

  if (parsed.commands.length > 0) {
    const recentCmds = parsed.commands.slice(-8);
    parts.push(`\n**Commands run by Astra (${parsed.commands.length})**:\n${recentCmds.map((c) => `- ${c}`).join('\n')}`);
  }

  const finalBody =
    lastMessageFromFile ||
    (parsed.messages.length > 0 ? parsed.messages[parsed.messages.length - 1] : '');

  if (finalBody) {
    parts.push(`\n${finalBody}`);
  } else {
    parts.push('\n(No final agent message captured.)');
  }

  return parts.join('\n');
}

function makeTempFile(prefix, ext) {
  const name = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  return path.join(os.tmpdir(), name);
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

async function executeCodexCall({
  requestId,
  mode, // 'exec' | 'resume'
  sessionId,
  prompt,
  cwd,
  model,
  effort,
  sandbox,
  worktree = false,
  addDirs = [],
  images = [],
  ephemeral = false,
  useUserConfig = false,
  outputSchema = null,
  timeoutSeconds = DEFAULT_TIMEOUT_SEC,
}) {
  const workDir = resolveWorkingDir(cwd);
  const chosenModel = String(model || DEFAULT_MODEL).trim();
  const chosenEffort = validateEffort(effort, 'high');
  const timeout = clampTimeout(timeoutSeconds);

  if (worktree && !isGitRepo(workDir)) {
    throw new Error(`worktree=true requires cwd to be inside a Git repository, but "${workDir}" is not a Git repo.`);
  }

  const outFile = makeTempFile('codex-astra-last', '.txt');
  let schemaFile = null;

  try {
    const args = ['exec'];
    if (mode === 'resume') {
      if (!sessionId || !String(sessionId).trim()) {
        throw new Error('session_id is required for astra_resume.');
      }
      args.push('resume');
    }

    args.push('-m', chosenModel);
    args.push('-c', `model_reasoning_effort="${chosenEffort}"`);
    args.push('-c', 'approval_policy="never"');

    if (process.platform === 'win32') {
      const winSandbox = process.env.ASTRA_WINDOWS_SANDBOX || 'elevated';
      if (winSandbox && winSandbox !== 'off') {
        args.push('-c', `windows.sandbox="${winSandbox}"`);
      }
    }

    if (!useUserConfig) {
      args.push('--ignore-user-config');
    }

    args.push('--skip-git-repo-check', '--json', '-o', outFile);

    if (mode === 'exec') {
      args.push('-C', workDir);
      if (sandbox) {
        args.push('-s', sandbox);
      }
      if (ephemeral) {
        args.push('--ephemeral');
      }
      if (worktree) {
        args.push('--worktree');
      }
      if (Array.isArray(addDirs)) {
        for (const d of addDirs) {
          if (d && String(d).trim()) {
            args.push('--add-dir', path.resolve(String(d)));
          }
        }
      }
    } else if (mode === 'resume') {
      if (sandbox) {
        args.push('-c', `sandbox_mode="${sandbox}"`);
      }
    }

    if (Array.isArray(images)) {
      for (const img of images) {
        if (img && String(img).trim()) {
          const imgPath = path.resolve(workDir, String(img));
          if (!fs.existsSync(imgPath)) {
            throw new Error(`Image file not found: ${imgPath}`);
          }
          args.push('-i', imgPath);
        }
      }
    }

    if (outputSchema && typeof outputSchema === 'object') {
      schemaFile = makeTempFile('codex-astra-schema', '.json');
      fs.writeFileSync(schemaFile, JSON.stringify(outputSchema, null, 2), 'utf8');
      args.push('--output-schema', schemaFile);
    }

    if (mode === 'resume') {
      args.push(String(sessionId).trim(), '-');
    } else {
      args.push('-');
    }

    const res = await runCodexExec({
      requestId,
      codexArgs: args,
      prompt,
      cwd: workDir,
      timeoutSeconds: timeout,
      outputLastMessageFile: outFile,
    });

    const parsed = parseCodexJsonl(res.stdout);
    if (!parsed.sessionId && sessionId) {
      parsed.sessionId = String(sessionId).trim();
    }

    if (res.timedOut) {
      return {
        isError: true,
        text: `Codex timed out after ${timeout}s.${parsed.sessionId ? ` Partial session_id: ${parsed.sessionId}` : ''}\n${res.stderr ? `stderr: ${res.stderr.slice(-1000)}` : ''}`,
      };
    }

    if (res.code !== 0) {
      const errDetail = parsed.errors.length > 0 ? parsed.errors.join('\n') : res.stderr || res.stdout.slice(-1500);
      return {
        isError: true,
        text: `Codex exited with code ${res.code} (${res.elapsedSec}s).\n${errDetail}`,
      };
    }

    const text = formatResultText({
      model: chosenModel,
      effort: chosenEffort,
      sandbox: sandbox || (mode === 'resume' ? 'inherited' : 'read-only'),
      parsed,
      lastMessageFromFile: res.lastMessageFromFile,
      elapsedSec: res.elapsedSec,
      extraMeta: [worktree ? 'worktree=true' : null],
    });

    return { isError: false, text };
  } finally {
    safeUnlink(outFile);
    safeUnlink(schemaFile);
  }
}

function handleStatus() {
  const inv = resolveCodexInvocation();
  const runQuick = (args) => {
    const r = spawnSync(inv.command, [...inv.prefixArgs, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      shell: Boolean(inv.shell),
      timeout: 8000,
    });
    return {
      status: r.status,
      output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    };
  };

  const version = runQuick(['--version']);
  const login = runQuick(['login', 'status']);

  let gpt62Models = [];
  const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(data) ? data : data.models || [];
      gpt62Models = list
        .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
        .map((m) => {
          const efforts = (m.supported_reasoning_levels || [])
            .map((e) => (typeof e === 'string' ? e : e.effort))
            .filter(Boolean);
          return `- ${m.slug} (${m.display_name || m.slug}): efforts=[${efforts.join(', ')}]`;
        });
    } catch (e) {
      gpt62Models = [`(Failed to read models_cache.json: ${e.message})`];
    }
  }

  const lines = [
    `## Codex Astra Bridge Status`,
    `- **Resolved binary**: \`${inv.command}\` (${inv.resolvedBy})`,
    `- **Codex CLI version**: ${version.output || '(unknown)'}`,
    `- **Auth status**: ${login.output || '(unknown)'}`,
    `- **Default model**: \`${DEFAULT_MODEL}\``,
    `- **Isolation mode**: \`--ignore-user-config\` (uses ChatGPT OAuth without Codex Desktop plugin interference)`,
    '',
    `### Available Visible Models`,
    ...(gpt62Models.length > 0 ? gpt62Models : ['- (models_cache.json not found)']),
  ];

  const isLoggedIn = /logged in/i.test(login.output);
  return {
    isError: !isLoggedIn,
    text: lines.join('\n'),
  };
}

function buildReviewPrompt(args) {
  const scope = args.scope || 'uncommitted';
  const focus = args.focus || 'correctness, edge cases, concurrency, security, performance, and API/data contract violations';
  const extra = args.instructions ? `\nAdditional instructions:\n${args.instructions}\n` : '';

  let scopeInstruction = '';
  if (scope === 'uncommitted') {
    scopeInstruction = 'Inspect all staged, unstaged, and untracked changes in the current Git repository (e.g., `git status`, `git diff`, `git diff --cached`).';
  } else if (scope === 'branch') {
    const base = args.base_branch || 'main';
    scopeInstruction = `Inspect all changes on the current branch compared to \`${base}\` (e.g., \`git diff ${base}...HEAD\`).`;
  } else if (scope === 'commit') {
    const sha = args.commit_sha || 'HEAD';
    scopeInstruction = `Inspect the changes introduced by commit \`${sha}\` (e.g., \`git show ${sha}\`).`;
  } else if (scope === 'paths' && Array.isArray(args.paths) && args.paths.length > 0) {
    scopeInstruction = `Read and audit these specific files/directories:\n${args.paths.map((p) => `- ${p}`).join('\n')}`;
  } else {
    scopeInstruction = 'Audit the requested code/files in the working directory.';
  }

  return [
    'You are GPT-6.2 Astra performing an independent, rigorous READ-ONLY code and architecture review.',
    'Do NOT edit, create, or delete any files.',
    '',
    `## Scope`,
    scopeInstruction,
    '',
    `## Audit Focus`,
    focus,
    extra,
    `## Required Output Format`,
    '1. **Verdict**: Approve / Approve with nits / Request changes.',
    '2. **Findings** (sorted by severity: Critical -> High -> Medium -> Low): for each finding include exact `file:line`, root cause, concrete failure scenario, and recommended fix.',
    '3. **Missing Tests / Verification Gaps**: specific test cases worth adding.',
    'Keep the review crisp, evidence-backed, and free of filler.',
  ].join('\n');
}

function buildCodeTaskPrompt(args) {
  const lines = [
    'You are GPT-6.2 Astra collaborating with Gemini (lead orchestrator in Antigravity).',
    'Complete the scoped engineering task below cleanly and thoroughly.',
    '',
    '## Task',
    String(args.task || '').trim(),
  ];

  if (args.constraints) {
    lines.push('', '## Constraints & Boundaries', String(args.constraints).trim());
  }
  if (args.verification_command) {
    lines.push(
      '',
      '## Verification',
      `Run and pass this verification command before finishing: \`${args.verification_command}\``
    );
  }

  lines.push(
    '',
    '## Final Report Requirements',
    'Summarize: (1) root cause / approach, (2) exact files modified with key changes, (3) verification commands run and pass/fail output, (4) any remaining caveats or follow-ups for Gemini.'
  );
  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'astra_consult',
    description:
      'Consult OpenAI GPT-6.2 Astra (or GPT-6.2 Sol) in READ-ONLY mode using the user\'s ChatGPT subscription quota. Best for complex algorithms, mathematical proofs/optimization, deep root-cause debugging, rigorous backend architecture, and independent second opinions. Astra can read files and run read-only inspection commands in cwd. Returns a session_id for follow-up via astra_resume.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Self-contained question or technical brief. Reference exact file paths in cwd so Astra can inspect them directly instead of pasting huge files.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path of the workspace/project directory for Astra to inspect.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'high',
          description:
            'Reasoning depth. Default "high" for standard consultation; use "xhigh" for hard algorithms, math proofs, or stubborn bugs; "max"/"ultra" only for extreme frontier reasoning; "medium"/"low" for quick checks.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Codex model slug. Defaults to "gpt-6.2-astra". Use "gpt-6.2-sol" for lightweight high-frequency tasks.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image paths to attach to the consultation.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'If true, do not persist session on disk (cannot be resumed later).',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max seconds to wait (15-1800, default 600).',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'astra_review',
    description:
      'Run an independent READ-ONLY code, diff, or security audit with GPT-6.2 Astra. Ideal for cross-model verification after Gemini writes critical code, or auditing security/concurrency/edge cases before merge.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path of the repository/workspace to review.',
        },
        scope: {
          type: 'string',
          enum: ['uncommitted', 'branch', 'commit', 'paths', 'custom'],
          default: 'uncommitted',
          description: 'What to review: uncommitted git changes, branch diff vs base_branch, specific commit, explicit file paths, or custom instructions.',
        },
        base_branch: {
          type: 'string',
          description: 'Base branch when scope="branch" (e.g. "main").',
        },
        commit_sha: {
          type: 'string',
          description: 'Commit SHA when scope="commit".',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'File or directory paths when scope="paths".',
        },
        focus: {
          type: 'string',
          description: 'Specific audit dimensions (e.g. "security, race conditions, numerical stability").',
        },
        instructions: {
          type: 'string',
          description: 'Additional context, invariants, or review instructions.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'high',
          description: 'Reasoning depth. Default "high"; use "xhigh" for security/concurrency/critical architecture reviews.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Codex model slug (default "gpt-6.2-astra").',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max seconds to wait (15-1800, default 600).',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'astra_code_task',
    description:
      'Delegate a scoped coding, refactoring, algorithm implementation, or complex debugging task to GPT-6.2 Astra with workspace-write sandbox permissions. Astra edits files and runs tests directly. Set worktree=true inside Git repos to isolate Astra\'s edits when Gemini works in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path of the target project/workspace directory.',
        },
        task: {
          type: 'string',
          description: 'Clear, self-contained specification of the implementation or bugfix task, including relevant file paths and acceptance criteria.',
        },
        constraints: {
          type: 'string',
          description: 'Explicit file boundaries or constraints (e.g. "Only modify src/solver/ and tests/; do not touch frontend files").',
        },
        verification_command: {
          type: 'string',
          description: 'Test/build command Astra should run to verify its work (e.g. "pytest tests/test_solver.py").',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'If true (Git repos only), run Astra in an isolated managed Git worktree to prevent file conflicts during parallel Gemini + Astra work.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra writable directories alongside cwd.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'xhigh',
          description: 'Reasoning depth. Defaults to "xhigh" for complex implementation/debugging tasks.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Codex model slug (default "gpt-6.2-astra").',
        },
        timeout_seconds: {
          type: 'integer',
          default: 900,
          description: 'Max seconds to wait (15-1800, default 900).',
        },
      },
      required: ['cwd', 'task'],
    },
  },
  {
    name: 'astra_resume',
    description:
      'Continue an existing GPT-6.2 Astra session using its session_id from a previous astra_consult, astra_review, or astra_code_task call. Preserves Astra\'s full prior context for iterative follow-ups, counterarguments, or refining a fix.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'The session_id (UUID) returned by a previous Astra tool call.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up question, feedback, or next instruction for Astra.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory (should match the original session cwd).',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: 'Optional sandbox override for this follow-up turn.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'high',
          description: 'Reasoning depth for this follow-up turn.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Codex model slug (default "gpt-6.2-astra").',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image paths to attach to the follow-up.',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max seconds to wait (15-1800, default 600).',
        },
      },
      required: ['session_id', 'prompt'],
    },
  },
  {
    name: 'astra_status',
    description:
      'Check local Codex CLI version, ChatGPT OAuth login status, resolved executable path, and available GPT-6.2 models. Runs locally with zero ChatGPT quota consumption.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function handleToolCall(requestId, name, args = {}) {
  try {
    if (name === 'astra_status') {
      const res = handleStatus();
      return {
        content: [{ type: 'text', text: res.text }],
        isError: res.isError,
      };
    }

    if (name === 'astra_consult') {
      const prompt = [
        'You are GPT-6.2 Astra collaborating as a read-only specialist with Gemini in Antigravity.',
        'Do NOT modify any files. Provide a rigorous, concrete, high-signal technical response.',
        '',
        String(args.prompt || '').trim(),
      ].join('\n');

      const res = await executeCodexCall({
        requestId,
        mode: 'exec',
        prompt,
        cwd: args.cwd,
        model: args.model || DEFAULT_MODEL,
        effort: args.reasoning_effort || 'high',
        sandbox: 'read-only',
        images: args.images,
        ephemeral: Boolean(args.ephemeral),
        timeoutSeconds: args.timeout_seconds ?? 600,
      });
      return {
        content: [{ type: 'text', text: res.text }],
        isError: res.isError,
      };
    }

    if (name === 'astra_review') {
      const prompt = buildReviewPrompt(args);
      const res = await executeCodexCall({
        requestId,
        mode: 'exec',
        prompt,
        cwd: args.cwd,
        model: args.model || DEFAULT_MODEL,
        effort: args.reasoning_effort || 'high',
        sandbox: 'read-only',
        ephemeral: false,
        timeoutSeconds: args.timeout_seconds ?? 600,
      });
      return {
        content: [{ type: 'text', text: res.text }],
        isError: res.isError,
      };
    }

    if (name === 'astra_code_task') {
      const prompt = buildCodeTaskPrompt(args);
      const res = await executeCodexCall({
        requestId,
        mode: 'exec',
        prompt,
        cwd: args.cwd,
        model: args.model || DEFAULT_MODEL,
        effort: args.reasoning_effort || 'xhigh',
        sandbox: 'workspace-write',
        worktree: Boolean(args.worktree),
        addDirs: args.add_dirs,
        ephemeral: false,
        timeoutSeconds: args.timeout_seconds ?? 900,
      });
      return {
        content: [{ type: 'text', text: res.text }],
        isError: res.isError,
      };
    }

    if (name === 'astra_resume') {
      const res = await executeCodexCall({
        requestId,
        mode: 'resume',
        sessionId: args.session_id,
        prompt: String(args.prompt || '').trim(),
        cwd: args.cwd,
        model: args.model || DEFAULT_MODEL,
        effort: args.reasoning_effort || 'high',
        sandbox: args.sandbox,
        images: args.images,
        timeoutSeconds: args.timeout_seconds ?? 600,
      });
      return {
        content: [{ type: 'text', text: res.text }],
        isError: res.isError,
      };
    }

    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Tool "${name}" failed: ${err.message}` }],
      isError: true,
    };
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    if (method === 'notifications/cancelled' && params && params.requestId !== undefined) {
      const child = activeChildren.get(String(params.requestId));
      if (child) {
        logErr(`Cancelling request ${params.requestId}`);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        activeChildren.delete(String(params.requestId));
      }
    }
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion =
        params && typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : '2025-03-26';
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const result = await handleToolCall(id, toolName, toolArgs);
      sendResult(id, result);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err.message || 'Internal error');
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    logErr(`Invalid JSON on stdin: ${err.message}`);
    return;
  }
  // Dispatch concurrently so multiple parallel tool calls don't block each other
  handleRequest(msg).catch((err) => {
    logErr(`Unhandled request error: ${err.stack || err.message}`);
  });
});

rl.on('close', () => {
  for (const child of activeChildren.values()) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  process.exit(0);
});
