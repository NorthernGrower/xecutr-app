/**
 * REA (github.com/morluto/rea) on this machine.
 *
 * The harness cannot carry an MCP client, so REA is used the way its own CLI
 * documents it: a public repository is cloned shallow into a temp directory and
 * `rea analyze` reads that checkout statically. JavaScript, Electron and .NET
 * targets need no decompiler. Deep native analysis would need Hopper, Ghidra or
 * IDA, none of which this box runs, so a native target comes back as REA's own
 * limitation rather than a hang.
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BIN = process.env.REA_BIN || 'rea';
/** owner/name, the only shape accepted: a URL would let a caller reach anything. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const CLONE_MS = Number(process.env.REA_CLONE_TIMEOUT_MS) || 120000;
const ANALYZE_MS = Number(process.env.REA_TIMEOUT_MS) || 240000;
/** What one reply may carry without crowding the model's own context. */
const MAX_CHARS = Number(process.env.REA_MAX_CHARS) || 6000;

const run = (command, args, timeout) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: 96 * 1024 * 1024,
        // `rea` keeps its config under $HOME; the container starts without one.
        // GIT_TERMINAL_PROMPT=0 turns "private or missing" into an error rather
        // than a clone that waits for a username nobody will type.
        env: { ...process.env, HOME: process.env.HOME || '/root', GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) =>
        resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }),
    );
  });

const firstLine = (text, fallback) =>
  (String(text || '').trim().split('\n').find((line) => line.trim()) || fallback).slice(0, 240);

const trim = (text) => {
  const value = String(text || '').trim();
  if (value.length <= MAX_CHARS) return { text: value, truncated: false };
  return { text: `${value.slice(0, MAX_CHARS)}\n… truncated at ${MAX_CHARS} characters`, truncated: true };
};

/** Whether the CLI is installed, and what it can do on this machine. */
async function doctor() {
  const answer = await run(BIN, ['--version'], 30000);
  if (answer.error) {
    return { ok: false, installed: false, error: firstLine(answer.stderr || answer.error.message, 'rea is not installed') };
  }
  const report = await run(BIN, ['doctor'], 60000);
  const { text } = trim(report.stdout || report.stderr || '');
  return { ok: true, installed: true, version: firstLine(answer.stdout, ''), report: text };
}

/**
 * One inspection. `rawTarget` may be given as owner/name or as the repository's
 * https address, because that is what someone pastes; anything else is refused
 * before a clone is attempted.
 */
async function inspect(rawTarget) {
  const target = String(rawTarget || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');

  if (!REPO.test(target)) {
    return { ok: false, error: 'Give a public GitHub repository as owner/name.' };
  }

  const started = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-'));
  try {
    const clone = await run(
      'git',
      ['clone', '--depth', '1', '--quiet', `https://github.com/${target}.git`, dir],
      CLONE_MS,
    );
    if (clone.error) {
      const detail = firstLine(clone.stderr || clone.error.message, 'git failed');
      // GitHub answers a private or missing repository with a credential prompt.
      const missing = /could not read username|authentication failed|repository not found|terminal prompts disabled/i.test(detail);
      return {
        ok: false,
        target,
        error: missing
          ? `${target} is private, or no such public repository exists.`
          : `Could not clone it: ${detail}`,
      };
    }

    const analysis = await run(BIN, ['analyze', dir, '--json'], ANALYZE_MS);
    const raw = String(analysis.stdout || '').trim();
    if (!raw) {
      return {
        ok: false,
        target,
        error: `REA returned nothing: ${firstLine(analysis.stderr || analysis.error?.message, 'no output')}`,
      };
    }

    const { text, truncated } = trim(raw);
    return {
      ok: true,
      target,
      evidence: text,
      truncated,
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { BIN, doctor, inspect };
