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
  version: '1.1.0',
};

const SERVER_INSTRUCTIONS = [
  'Bridge to OpenAI GPT-6.2 Astra and GPT-6.2 Sol via local Codex CLI using the user\'s ChatGPT subscription quota.',
  'Default to single-agent Gemini execution for routine or tightly coupled sequential work; invoke Astra for high-leverage tasks: rationale-isolated reviews, hard math/algorithms, stubborn root-cause debugging, or disjoint parallel modules.',
  'Tools: astra_consult (read-only), astra_review (read-only), astra_code_task (workspace-write, optional managed Git worktree), astra_resume (preserves original session model/effort/cwd), astra_status (zero-quota check).',
].join(' ');

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write']);
const VALID_REVIEW_SCOPES = new Set(['uncommitted', 'branch', 'commit', 'paths', 'custom']);
const DEFAULT_MODEL = process.env.ASTRA_DEFAULT_MODEL || 'gpt-6.2-astra';
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 1500; // Strictly below mcp_config.json timeoutSeconds (1800) for response headroom
const MAX_STDERR_BYTES = 32 * 1024;
const MAX_PERSISTED_SESSIONS = 200;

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

function getPluginDataDir() {
  const base =
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-astra-collab');
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function getSessionStorePath() {
  return path.join(getPluginDataDir(), 'sessions.json');
}

function loadSessionStore() {
  const file = getSessionStorePath();
  if (!fs.existsSync(file)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function saveSessionRecord(sessionId, record) {
  if (!sessionId) return;
  try {
    const store = loadSessionStore();
    store[sessionId] = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
    const entries = Object.entries(store);
    if (entries.length > MAX_PERSISTED_SESSIONS) {
      entries.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_PERSISTED_SESSIONS));
      fs.writeFileSync(getSessionStorePath(), JSON.stringify(trimmed, null, 2), 'utf8');
    } else {
      fs.writeFileSync(getSessionStorePath(), JSON.stringify(store, null, 2), 'utf8');
    }
  } catch (err) {
    logErr(`Failed to persist session metadata: ${err.message}`);
  }
}

function getSessionRecord(sessionId) {
  if (!sessionId) return null;
  const store = loadSessionStore();
  return store[String(sessionId).trim()] || null;
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve Codex CLI executable WITHOUT shell: true (prevents cmd.exe quoting/metacharacter bugs).
 */
function resolveCodexInvocation() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    const ext = path.extname(process.env.CODEX_BIN).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return { command: process.execPath, prefixArgs: [process.env.CODEX_BIN], resolvedBy: 'CODEX_BIN-js' };
    }
    return { command: process.env.CODEX_BIN, prefixArgs: [], resolvedBy: 'CODEX_BIN' };
  }

  if (process.platform === 'win32') {
    const candidateRoots = [
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null,
      path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
      ...(process.env.PATH || '').split(';').filter(Boolean),
    ].filter(Boolean);

    const seen = new Set();
    for (const root of candidateRoots) {
      const key = root.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const directExe = path.join(root, 'codex.exe');
      if (fs.existsSync(directExe)) {
        return { command: directExe, prefixArgs: [], resolvedBy: 'path-exe' };
      }

      const npmPkg = path.join(root, 'node_modules', '@openai', 'codex');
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
    }

    throw new Error(
      'Could not locate native codex.exe or @openai/codex/bin/codex.js (refusing unsafe cmd.exe shell fallback). Install @openai/codex globally or set CODEX_BIN.'
    );
  }

  return { command: 'codex', prefixArgs: [], resolvedBy: 'path' };
}

function buildChildEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  // Enforce ChatGPT subscription OAuth unless caller explicitly allows API key billing
  if (process.env.ASTRA_ALLOW_API_KEY !== '1') {
    delete env.CODEX_API_KEY;
    delete env.OPENAI_API_KEY;
  }
  return env;
}

function validateEffort(effort, fallback) {
  if (effort === undefined || effort === null || String(effort).trim() === '') return fallback;
  const normalized = String(effort).trim().toLowerCase();
  if (!VALID_EFFORTS.has(normalized)) {
    throw new Error(`Invalid reasoning_effort "${effort}". Allowed: ${[...VALID_EFFORTS].join(', ')}`);
  }
  return normalized;
}

function validateSandbox(sandbox, fallback) {
  if (sandbox === undefined || sandbox === null || String(sandbox).trim() === '') return fallback;
  const normalized = String(sandbox).trim().toLowerCase();
  if (!VALID_SANDBOXES.has(normalized)) {
    throw new Error(`Invalid sandbox "${sandbox}". Allowed: ${[...VALID_SANDBOXES].join(', ')}`);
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

function runGit(dir, args) {
  return spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
}

function getGitRepoInfo(dir) {
  const inside = runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return null;
  }
  const top = runGit(dir, ['rev-parse', '--show-toplevel']);
  const head = runGit(dir, ['rev-parse', '--verify', 'HEAD']);
  const dirty = runGit(dir, ['status', '--porcelain']);
  return {
    root: top.status === 0 ? path.resolve(top.stdout.trim()) : dir,
    headSha: head.status === 0 ? head.stdout.trim() : null,
    isDirty: dirty.status === 0 && dirty.stdout.trim().length > 0,
  };
}

/**
 * Create a managed Git worktree so parallel edits stay isolated even with --ignore-user-config.
 */
function createManagedWorktree(workDir) {
  const gitInfo = getGitRepoInfo(workDir);
  if (!gitInfo) {
    throw new Error(`worktree=true requires cwd to be inside a Git repository, but "${workDir}" is not a Git repo.`);
  }
  if (!gitInfo.headSha) {
    throw new Error(`worktree=true requires at least one commit (HEAD) in "${workDir}".`);
  }

  const wtBase = path.join(getPluginDataDir(), 'worktrees');
  fs.mkdirSync(wtBase, { recursive: true });
  const repoSlug = path.basename(gitInfo.root).replace(/[^a-zA-Z0-9._-]/g, '_');
  const wtDir = path.join(wtBase, `${repoSlug}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

  const res = runGit(gitInfo.root, ['worktree', 'add', '--detach', wtDir, gitInfo.headSha]);
  if (res.status !== 0) {
    throw new Error(`Failed to create Git worktree at "${wtDir}": ${(res.stderr || res.stdout || '').trim()}`);
  }

  // Preserve subdirectory relative to repo root if caller targeted a subdirectory
  const relSubdir = path.relative(gitInfo.root, workDir);
  const effectiveCwd = relSubdir && !relSubdir.startsWith('..') ? path.join(wtDir, relSubdir) : wtDir;

  return {
    worktreeRoot: wtDir,
    effectiveCwd,
    sourceRoot: gitInfo.root,
    baseSha: gitInfo.headSha,
    sourceWasDirty: gitInfo.isDirty,
  };
}

function clampTimeout(sec, fallback = DEFAULT_TIMEOUT_SEC) {
  const val = Number(sec);
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return Math.min(Math.max(Math.round(val), 15), MAX_TIMEOUT_SEC);
}

function killProcessTree(child) {
  if (!child || child.killed || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2500);
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

/**
 * Incremental JSONL event accumulator (avoids retaining full stdout in memory).
 */
function createJsonlCollector() {
  const state = {
    sessionId: null,
    usage: null,
    turnCompleted: false,
    turnFailed: false,
    messages: [],
    fileChanges: [],
    failedFileChanges: [],
    commands: [],
    errors: [],
    remainder: '',
  };

  function processLine(rawLine) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) return;

    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }

    if (ev.type === 'thread.started' && ev.thread_id) {
      state.sessionId = String(ev.thread_id);
    } else if (ev.type === 'turn.completed') {
      state.turnCompleted = true;
      if (ev.usage) state.usage = ev.usage;
    } else if (ev.type === 'turn.failed') {
      state.turnFailed = true;
      if (ev.error) {
        state.errors.push(typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error));
      } else {
        state.errors.push('Turn failed without error details.');
      }
    } else if (ev.type === 'error' && ev.message) {
      state.errors.push(String(ev.message));
    } else if (ev.type === 'item.completed' && ev.item) {
      const item = ev.item;
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        state.messages.push(item.text.trim());
      } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
        const failed = String(item.status || '').toLowerCase() === 'failed';
        for (const ch of item.changes) {
          if (ch && ch.path) {
            const label = `${ch.kind || 'edit'}: ${ch.path}`;
            if (failed) state.failedFileChanges.push(label);
            else state.fileChanges.push(label);
          }
        }
      } else if (item.type === 'command_execution' && item.command) {
        const status = item.exit_code !== undefined ? `exit=${item.exit_code}` : item.status || 'done';
        state.commands.push(`\`${String(item.command).slice(0, 120)}\` (${status})`);
      }
    }
  }

  return {
    push(chunk) {
      state.remainder += chunk;
      const lines = state.remainder.split(/\r?\n/);
      state.remainder = lines.pop() ?? '';
      for (const l of lines) processLine(l);
    },
    finish() {
      if (state.remainder) {
        processLine(state.remainder);
        state.remainder = '';
      }
      return state;
    },
  };
}

/**
 * Run a Codex CLI command asynchronously with incremental JSONL parsing,
 * bounded stderr tail, safe stdin error handling, and process-tree cleanup.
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
    let inv;
    try {
      inv = resolveCodexInvocation();
    } catch (err) {
      reject(err);
      return;
    }

    const fullArgs = [...inv.prefixArgs, ...codexArgs];
    const startMs = Date.now();

    const child = spawn(inv.command, fullArgs, {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(),
    });

    if (requestId !== undefined) {
      activeChildren.set(String(requestId), child);
    }

    const collector = createJsonlCollector();
    let stderrTail = '';
    let stderrTruncated = false;
    let stdinError = null;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutSeconds * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      collector.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
        stderrTruncated = true;
      }
    });

    // Prevent EPIPE on early child exit from crashing the MCP server
    child.stdin.on('error', (err) => {
      stdinError = err.message;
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
      const parsed = collector.finish();

      let lastMessageFromFile = '';
      if (outputLastMessageFile && fs.existsSync(outputLastMessageFile)) {
        try {
          lastMessageFromFile = fs.readFileSync(outputLastMessageFile, 'utf8').trim();
        } catch {
          // ignore
        }
      }

      const trimmedStderr = stderrTail.trim();
      resolve({
        code,
        timedOut,
        stdinError,
        elapsedSec,
        parsed,
        stderr: stderrTruncated ? `[stderr truncated to last ${MAX_STDERR_BYTES} bytes]\n${trimmedStderr}` : trimmedStderr,
        lastMessageFromFile,
      });
    });

    try {
      child.stdin.end(prompt, 'utf8');
    } catch (err) {
      stdinError = err.message;
    }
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
  worktreeInfo = null,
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

  if (worktreeInfo) {
    const wtStatus = runGit(worktreeInfo.worktreeRoot, ['status', '--short']);
    const dirtyNote = worktreeInfo.sourceWasDirty
      ? ' (note: source repo had uncommitted edits; worktree branched cleanly from HEAD)'
      : '';
    parts.push(
      `\n**Isolated Git Worktree**: \`${worktreeInfo.effectiveCwd}\` (base=${worktreeInfo.baseSha.slice(0, 12)})${dirtyNote}`
    );
    if (wtStatus.status === 0 && wtStatus.stdout.trim()) {
      parts.push(`**Worktree git status**:\n\`\`\`\n${wtStatus.stdout.trim()}\n\`\`\``);
    }
    parts.push(
      `Inspect diff via \`git -C "${worktreeInfo.worktreeRoot}" diff\` and remove when done via \`git -C "${worktreeInfo.sourceRoot}" worktree remove "${worktreeInfo.worktreeRoot}"\`.`
    );
  }

  if (parsed.fileChanges.length > 0) {
    const uniqueFiles = [...new Set(parsed.fileChanges)];
    parts.push(`\n**Files modified (${uniqueFiles.length})**:\n${uniqueFiles.map((f) => `- ${f}`).join('\n')}`);
  }

  if (parsed.failedFileChanges.length > 0) {
    const uniqueFailed = [...new Set(parsed.failedFileChanges)];
    parts.push(`\n**Failed patch attempts (${uniqueFailed.length})**:\n${uniqueFailed.map((f) => `- ${f}`).join('\n')}`);
  }

  if (parsed.commands.length > 0) {
    const recentCmds = parsed.commands.slice(-8);
    parts.push(`\n**Commands run (${parsed.commands.length})**:\n${recentCmds.map((c) => `- ${c}`).join('\n')}`);
  }

  const finalBody =
    lastMessageFromFile ||
    (parsed.messages.length > 0 ? parsed.messages[parsed.messages.length - 1] : '');

  if (finalBody) {
    parts.push(`\n${finalBody}`);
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
  let workDir;
  let chosenModel;
  let chosenEffort;
  let chosenSandbox;
  let worktreeInfo = null;

  if (mode === 'resume') {
    const sid = sessionId ? String(sessionId).trim() : '';
    if (!sid) {
      throw new Error('session_id is required for astra_resume.');
    }
    const saved = getSessionRecord(sid);

    if (saved) {
      if (model && String(model).trim() !== saved.model) {
        throw new Error(
          `Model mismatch on astra_resume: session ${sid} was created with "${saved.model}", but caller requested "${model}". Switching models in GPT-6.2 drops reasoning state; omit model or start a new session.`
        );
      }
      if (cwd && normalizePathForCompare(cwd) !== normalizePathForCompare(saved.cwd)) {
        throw new Error(
          `Workspace mismatch on astra_resume: session ${sid} belongs to "${saved.cwd}", but caller passed cwd="${path.resolve(String(cwd))}". Pass the matching cwd or start a new session.`
        );
      }
      workDir = resolveWorkingDir(saved.cwd);
      chosenModel = saved.model;
      chosenEffort = validateEffort(effort, saved.effort || 'high');
      chosenSandbox = validateSandbox(sandbox, saved.sandbox || 'read-only');
    } else {
      workDir = resolveWorkingDir(cwd);
      chosenModel = String(model || DEFAULT_MODEL).trim();
      chosenEffort = validateEffort(effort, 'high');
      chosenSandbox = validateSandbox(sandbox, undefined);
    }
  } else {
    workDir = resolveWorkingDir(cwd);
    chosenModel = String(model || DEFAULT_MODEL).trim();
    chosenEffort = validateEffort(effort, 'high');
    chosenSandbox = validateSandbox(sandbox, 'read-only');

    if (worktree) {
      worktreeInfo = createManagedWorktree(workDir);
      workDir = worktreeInfo.effectiveCwd;
    }
  }

  const timeout = clampTimeout(timeoutSeconds);

  // Validate and resolve addDirs relative to workDir
  const resolvedAddDirs = [];
  if (mode === 'exec' && Array.isArray(addDirs)) {
    for (const d of addDirs) {
      if (!d || !String(d).trim()) continue;
      const abs = path.resolve(workDir, String(d).trim());
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        throw new Error(`Additional directory does not exist or is not a directory: ${abs}`);
      }
      resolvedAddDirs.push(abs);
    }
  }

  const outFile = makeTempFile('codex-astra-last', '.txt');
  let schemaFile = null;

  try {
    const args = ['exec'];
    if (mode === 'resume') {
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
      if (chosenSandbox) {
        args.push('-s', chosenSandbox);
      }
      if (ephemeral) {
        args.push('--ephemeral');
      }
      for (const absDir of resolvedAddDirs) {
        args.push('--add-dir', absDir);
      }
    } else if (mode === 'resume') {
      if (chosenSandbox) {
        args.push('-c', `sandbox_mode="${chosenSandbox}"`);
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

    const parsed = res.parsed;
    if (!parsed.sessionId && sessionId) {
      parsed.sessionId = String(sessionId).trim();
    }

    const finalBody =
      res.lastMessageFromFile ||
      (parsed.messages.length > 0 ? parsed.messages[parsed.messages.length - 1] : '');

    const extraMeta = [
      worktreeInfo ? `worktree=${worktreeInfo.worktreeRoot}` : null,
      resolvedAddDirs.length > 0 ? `add_dirs=${resolvedAddDirs.join(',')}` : null,
    ];

    if (res.timedOut) {
      return {
        isError: true,
        text: [
          `Codex timed out after ${timeout}s.${parsed.sessionId ? ` session_id=${parsed.sessionId}` : ''}`,
          worktreeInfo ? `worktree_path=${worktreeInfo.effectiveCwd}` : null,
          parsed.fileChanges.length > 0 ? `Confirmed partial modifications:\n${[...new Set(parsed.fileChanges)].map((f) => `- ${f}`).join('\n')}` : null,
          res.stderr ? `stderr:\n${res.stderr}` : null,
        ].filter(Boolean).join('\n\n'),
      };
    }

    const failed =
      res.code !== 0 ||
      parsed.turnFailed ||
      !parsed.turnCompleted ||
      !finalBody;

    if (failed) {
      const reasons = [];
      if (res.code !== 0) reasons.push(`exit_code=${res.code}`);
      if (parsed.turnFailed) reasons.push('turn.failed event received');
      if (!parsed.turnCompleted) reasons.push('turn.completed event missing');
      if (!finalBody) reasons.push('empty final agent message');
      if (res.stdinError) reasons.push(`stdin_error=${res.stdinError}`);

      const diag = [
        `Codex call failed (${reasons.join(', ')}; elapsed=${res.elapsedSec}s).`,
        parsed.sessionId ? `session_id=${parsed.sessionId}` : null,
        worktreeInfo ? `worktree_path=${worktreeInfo.effectiveCwd}` : null,
        parsed.errors.length > 0 ? `Errors:\n${parsed.errors.join('\n')}` : null,
        parsed.fileChanges.length > 0 ? `Confirmed partial modifications:\n${[...new Set(parsed.fileChanges)].map((f) => `- ${f}`).join('\n')}` : null,
        parsed.failedFileChanges.length > 0 ? `Failed patches:\n${[...new Set(parsed.failedFileChanges)].map((f) => `- ${f}`).join('\n')}` : null,
        finalBody ? `Last partial message:\n${finalBody}` : null,
        res.stderr ? `stderr:\n${res.stderr}` : null,
      ].filter(Boolean).join('\n\n');

      return { isError: true, text: diag };
    }

    // Persist verified session metadata ONLY after a confirmed successful turn
    if (parsed.sessionId && !ephemeral) {
      saveSessionRecord(parsed.sessionId, {
        model: chosenModel,
        effort: chosenEffort,
        cwd: workDir,
        sandbox: chosenSandbox || 'read-only',
      });
    }

    const text = formatResultText({
      model: chosenModel,
      effort: chosenEffort,
      sandbox: chosenSandbox || 'inherited',
      parsed,
      lastMessageFromFile: res.lastMessageFromFile,
      elapsedSec: res.elapsedSec,
      extraMeta,
      worktreeInfo,
    });

    return { isError: false, text };
  } finally {
    safeUnlink(outFile);
    safeUnlink(schemaFile);
  }
}

function handleStatus() {
  let inv;
  try {
    inv = resolveCodexInvocation();
  } catch (err) {
    return { isError: true, text: `Codex Astra Bridge Status: ERROR\n${err.message}` };
  }

  const runQuick = (args) => {
    const r = spawnSync(inv.command, [...inv.prefixArgs, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      env: buildChildEnv(),
      timeout: 8000,
    });
    return {
      status: r.status,
      output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    };
  };

  const version = runQuick(['--version']);
  const login = runQuick(['login', 'status']);
  const loginOut = login.output;

  let authMode = 'logged-out';
  let isHealthy = false;
  if (login.status === 0 && /\blogged in using chatgpt\b/i.test(loginOut)) {
    authMode = 'chatgpt-subscription';
    isHealthy = true;
  } else if (login.status === 0 && /\blogged in\b/i.test(loginOut) && !/\bnot logged in\b/i.test(loginOut)) {
    authMode = 'non-chatgpt-credentials';
    isHealthy = true;
  }

  let visibleModels = [];
  const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(data) ? data : data.models || [];
      visibleModels = list
        .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
        .map((m) => {
          const efforts = (m.supported_reasoning_levels || [])
            .map((e) => (typeof e === 'string' ? e : e.effort))
            .filter(Boolean);
          return `- ${m.slug} (${m.display_name || m.slug}): efforts=[${efforts.join(', ')}]`;
        });
    } catch (e) {
      visibleModels = [`(Failed to read models_cache.json: ${e.message})`];
    }
  }

  const lines = [
    '## Codex Astra Bridge Status',
    `- **Resolved binary**: \`${inv.command}\` (${inv.resolvedBy})`,
    `- **Codex CLI version**: ${version.output || '(unknown)'}`,
    `- **Auth status**: ${loginOut || '(unknown)'} (exit=${login.status}, mode=${authMode})`,
    `- **Default model**: \`${DEFAULT_MODEL}\``,
    `- **Isolation mode**: \`--ignore-user-config\` + ChatGPT subscription OAuth enforced (\`CODEX_API_KEY\` stripped)`,
    `- **Session store**: \`${getSessionStorePath()}\``,
    '',
    '### Available Visible Models',
    ...(visibleModels.length > 0 ? visibleModels : ['- (models_cache.json not found)']),
  ];

  return {
    isError: !isHealthy,
    text: lines.join('\n'),
  };
}

function buildReviewPrompt(args) {
  const scope = args.scope || 'uncommitted';
  if (!VALID_REVIEW_SCOPES.has(scope)) {
    throw new Error(`Invalid review scope "${scope}". Allowed: ${[...VALID_REVIEW_SCOPES].join(', ')}`);
  }
  if (scope === 'paths' && (!Array.isArray(args.paths) || args.paths.filter((p) => p && String(p).trim()).length === 0)) {
    throw new Error('scope="paths" requires a non-empty paths array.');
  }

  const focus =
    args.focus ||
    'logic bugs, behavioral regressions, concurrency/race conditions, security vulnerabilities, edge cases, and API/data contract violations';
  const extra = args.instructions ? `\n## Specification & Caller Instructions\n${args.instructions}\n` : '';

  let scopeInstruction = '';
  if (scope === 'uncommitted') {
    scopeInstruction = 'Inspect all staged, unstaged, and untracked changes in the current Git repository (`git status`, `git diff`, `git diff --cached`, and newly created files).';
  } else if (scope === 'branch') {
    const base = args.base_branch || 'main';
    scopeInstruction = `Inspect all changes on the current branch compared to \`${base}\` (\`git diff ${base}...HEAD\` and affected files).`;
  } else if (scope === 'commit') {
    const sha = args.commit_sha || 'HEAD';
    scopeInstruction = `Inspect the changes introduced by commit \`${sha}\` (\`git show ${sha}\` and surrounding context).`;
  } else if (scope === 'paths') {
    scopeInstruction = `Read and audit these specific files/directories:\n${args.paths.map((p) => `- ${p}`).join('\n')}`;
  } else {
    scopeInstruction = 'Audit the requested code/files in the working directory per Caller Instructions.';
  }

  return [
    'You are an independent, adversarial code and architecture reviewer (READ-ONLY).',
    'Audience: a peer engineering agent that will verify your exact citations and act on them directly. Do NOT edit, create, or delete any files.',
    '',
    '## Review Principles',
    '- EVIDENCE-FIRST: Anchor every claim to actual inspected `file:line` references, observed invariants, or read-only checks. Never speculate about unread files.',
    '- ANTI-SYCOPHANCY: Do NOT assume the code or any implied rationale is correct. Actively look for broken invariants, edge-case regressions, hidden assumptions, and missing checks.',
    '- NO TRUNCATED REASONING: Include the exact failure trigger and concrete fix for each defect so the reader has full technical context without re-investigating.',
    '',
    '## Scope',
    scopeInstruction,
    '',
    '## Audit Focus',
    focus,
    extra,
    '## Default Output Structure (unless Caller Instructions specify another format)',
    '1. **Findings** (ordered strictly by severity: Critical -> High -> Medium -> Low): for each defect provide exact `file:line`, root cause, concrete failure scenario/input, and recommended fix. If no blocking defects exist, state that explicitly.',
    '2. **Assumptions & Open Questions**: ambiguous requirements or implicit invariants that could break callers.',
    '3. **Missing Tests & Residual Risks**: specific untested edge cases or verification gaps (required even when approving).',
    '4. **Verdict & Brief Summary** (after findings by default): Approve / Approve with nits / Request changes, justified by observed structural guarantees or tests rather than generic praise.',
  ].join('\n');
}

function buildCodeTaskPrompt(args, chosenModel) {
  const lines = [
    `You are an autonomous engineering peer (${chosenModel}) executing a scoped coding task inside a workspace.`,
    'Audience: a peer engineering agent (Gemini) that will inspect your diff and integrate your work.',
    '',
    '## Goal & Specification',
    String(args.task || '').trim(),
  ];

  if (args.constraints) {
    lines.push('', '## Scope & Negative Constraints', String(args.constraints).trim());
  }

  lines.push(
    '',
    '## Engineering Standards',
    '- Reuse existing codebase patterns and conventions; do not refactor unrelated code or introduce speculative abstractions.',
    '- Act autonomously to completion: if minor implementation details are unspecified, make a safe, well-reasoned assumption, note it briefly in your report, and proceed rather than pausing to ask.',
    '- Write or update targeted tests only when requested or needed to cover the target bug/regression; verify with symptom-based checks rather than superficial string matching.',
    '- Never claim a check passed unless you executed it and observed exit code 0.'
  );

  if (args.verification_command) {
    lines.push(
      '',
      '## Done-When Verification',
      `Run and pass this verification check before finishing: \`${args.verification_command}\``
    );
  }

  lines.push(
    '',
    '## Required Handoff Report',
    'Provide complete technical details (do not omit critical caveats for brevity):',
    '1. **Root Cause / Approach & Assumptions**: key design choices and any assumptions made.',
    '2. **Exact Changes**: modified/created files with exact symbols and behavioral impact.',
    '3. **Verification Results**: exact commands executed, exit status, and observed results.',
    '4. **Residual Risks / Follow-ups**: edge cases or integration points for Gemini to double-check.'
  );
  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'astra_consult',
    description:
      'READ-ONLY specialist consultation via GPT-6.2 Astra (or Sol) on ChatGPT quota. Use for hard math/algorithms, stubborn root-cause debugging, or strict architecture design. Avoid for routine reads or simple sequential steps. Returns session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Self-contained 4-part brief: Goal, exact file paths/logs in cwd, Constraints, Expected Output.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path of the workspace directory.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'high',
          description: 'Depth: "high" default; "xhigh" for hard math/bugs; "max"/"ultra" for frontier proofs; "medium" for bounded checks.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Model slug (default "gpt-6.2-astra"; "gpt-6.2-sol" for bounded quick checks).',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image paths.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'If true, session is not persisted for resume.',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max wait in seconds (15-1500, default 600).',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'astra_review',
    description:
      'Rationale-isolated, adversarial READ-ONLY code/diff/security audit via GPT-6.2 Astra (severity-ordered findings with file:line evidence).',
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
          description: 'Review scope.',
        },
        base_branch: {
          type: 'string',
          description: 'Base branch for scope="branch" (default "main").',
        },
        commit_sha: {
          type: 'string',
          description: 'Commit SHA for scope="commit".',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Required non-empty file/directory paths for scope="paths".',
        },
        focus: {
          type: 'string',
          description: 'Audit focus areas (e.g. "security, concurrency, edge cases").',
        },
        instructions: {
          type: 'string',
          description: 'Specs and invariants only—omit your own rationale/self-justification so review stays non-sycophantic.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'high',
          description: 'Depth: "high" default; "xhigh" for security/concurrency/critical reviews.',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Model slug (default "gpt-6.2-astra").',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max wait in seconds (15-1500, default 600).',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'astra_code_task',
    description:
      'Delegate a self-contained coding/refactoring/bugfix task to GPT-6.2 Astra with workspace-write sandbox. Set worktree=true inside Git repos to isolate edits in a bridge-managed Git worktree when Gemini works in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path of target project/workspace directory.',
        },
        task: {
          type: 'string',
          description: '4-part specification: Goal, target files/symbols, behavioral requirements, acceptance criteria.',
        },
        constraints: {
          type: 'string',
          description: 'Explicit negative file/dependency boundaries.',
        },
        verification_command: {
          type: 'string',
          description: 'Runnable symptom-based test/build command to pass before finishing.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'If true (Git repos only), creates an isolated Git worktree from HEAD and returns its exact path for inspection.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra writable directories (resolved relative to cwd).',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          default: 'xhigh',
          description: 'Depth (default "xhigh").',
        },
        model: {
          type: 'string',
          default: 'gpt-6.2-astra',
          description: 'Model slug (default "gpt-6.2-astra").',
        },
        timeout_seconds: {
          type: 'integer',
          default: 900,
          description: 'Max wait in seconds (15-1500, default 900).',
        },
      },
      required: ['cwd', 'task'],
    },
  },
  {
    name: 'astra_resume',
    description:
      'Continue an existing session by session_id. Automatically preserves the original model, effort, workspace cwd, and sandbox (rejects model or workspace mismatches).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'UUID session_id from a previous Astra call.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up question, counter-evidence, or next instruction.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace path (must match original session cwd if known).',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: 'Optional sandbox override.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional effort override (omit to inherit original session effort).',
        },
        model: {
          type: 'string',
          description: 'Leave unset to reuse the original session model (switching models is rejected to preserve GPT-6.2 reasoning state).',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image paths.',
        },
        timeout_seconds: {
          type: 'integer',
          default: 600,
          description: 'Max wait in seconds (15-1500, default 600).',
        },
      },
      required: ['session_id', 'prompt'],
    },
  },
  {
    name: 'astra_status',
    description:
      'Zero-quota local health check: Codex CLI version, ChatGPT OAuth login mode, binary path, and visible models.',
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
      const chosenModel = String(args.model || DEFAULT_MODEL).trim();
      const prompt = [
        `You are a READ-ONLY specialist engineering peer (${chosenModel}) collaborating with Gemini in Antigravity.`,
        'Audience: an engineering agent that will verify your citations and integrate your technical conclusions directly. Do NOT edit, create, or delete any files.',
        '',
        'Standards:',
        '- Evidence-first: anchor claims to inspected files (`file:line`), concrete formulas/counterexamples, or read-only checks. Never guess unread file contents.',
        '- Anti-sycophancy: challenge flawed premises, hidden assumptions, or suboptimal designs directly; if a simpler approach is strictly better, say so.',
        '- Complete technical context: do not clip critical edge cases, caveats, or derivation steps for brevity. If minor details are missing, state your assumption explicitly and deliver a complete answer rather than pausing to ask clarifying questions.',
        '',
        String(args.prompt || '').trim(),
      ].join('\n');

      const res = await executeCodexCall({
        requestId,
        mode: 'exec',
        prompt,
        cwd: args.cwd,
        model: chosenModel,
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
      const chosenModel = String(args.model || DEFAULT_MODEL).trim();
      const prompt = buildCodeTaskPrompt(args, chosenModel);
      const res = await executeCodexCall({
        requestId,
        mode: 'exec',
        prompt,
        cwd: args.cwd,
        model: chosenModel,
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
        model: args.model,
        effort: args.reasoning_effort,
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
        killProcessTree(child);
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
  handleRequest(msg).catch((err) => {
    logErr(`Unhandled request error: ${err.stack || err.message}`);
  });
});

rl.on('close', () => {
  for (const child of activeChildren.values()) {
    killProcessTree(child);
  }
  process.exit(0);
});
