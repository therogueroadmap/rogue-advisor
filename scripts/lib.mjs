// Shared helpers for the rogue-advisor hooks.
// Node.js built-in modules only (Node 18 or later). No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const MOMENTS = ['plan', 'stuck', 'pivot', 'final'];

// Accepted synonyms for the moment, Spanish included.
const MOMENT_ALIASES = {
  plan: 'plan', planning: 'plan', before: 'plan', antes: 'plan',
  stuck: 'stuck', error: 'stuck', blocked: 'stuck', atascado: 'stuck',
  pivot: 'pivot', change: 'pivot', approach: 'pivot', cambio: 'pivot',
  final: 'final', done: 'final', finish: 'final', fin: 'final', terminado: 'final',
};

// How the write gate starts its two refusals. The condenser recognizes them.
export const GATE_MISSING = 'This is the first write and the advisor has not been consulted yet.';
export const GATE_RUNNING = 'The advisor is still working and its verdict has not arrived yet.';

export function parseMoment(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(/\b(?:moment|momento)\s*[:=]\s*([a-záéíóúñ]+)/i);
  if (!m) return null;
  return MOMENT_ALIASES[m[1].toLowerCase()] || null;
}

export async function readStdinJson() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

// Plugin options. Claude Code exports each userConfig value as CLAUDE_PLUGIN_OPTION_<KEY>.
export function options() {
  const env = process.env;
  const get = (k, d) => {
    const v = env['CLAUDE_PLUGIN_OPTION_' + k.toUpperCase()];
    return v === undefined || v === '' ? d : v;
  };
  const bool = (v) => !(String(v).toLowerCase() === 'false' || v === '0' || v === false);
  const disabled = env.ADVISOR_DISABLE === '1';
  const words = parseInt(get('max_words', '100'), 10);
  const wait = (env.ADVISOR_WAIT_MS || '').trim();
  return {
    model: get('advisor_model', 'opus'),
    mode: get('packet_mode', 'condensed') === 'full' ? 'full' : 'condensed',
    enforce: bool(get('enforce', 'false')) && !disabled,
    scope: get('gate_scope', 'session') === 'prompt' ? 'prompt' : 'session',
    injectRules: bool(get('inject_rules', 'true')) && !disabled,
    maxWords: Number.isFinite(words) ? Math.min(400, Math.max(40, words)) : 100,
    // Digits only: anything else, such as "5m", means the default of 5 minutes.
    answerWaitMs: /^\d+$/.test(wait) ? Number(wait) : 5 * 60 * 1000,
  };
}

export function dataDir() {
  const d = process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), '.claude', 'rogue-advisor-data');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function safeId(s) {
  return String(s || 'no-session').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 120);
}

export function statePath(sessionId) {
  const d = path.join(dataDir(), 'state');
  fs.mkdirSync(d, { recursive: true });
  return path.join(d, safeId(sessionId) + '.json');
}

// Hooks run as separate processes and some fire at once: hold this around every
// read-change-write of the state. It gives up after a while rather than block.
export function withStateLock(sessionId, fn) {
  const lock = statePath(sessionId) + '.lock';
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 4000;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      held = true;
    } catch {
      // A lock left behind by a killed hook expires.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 3000) fs.rmSync(lock, { force: true }); } catch { /* gone */ }
      Atomics.wait(sleep, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}

export function freshState() {
  return {
    consults: 0,
    lastNumber: 0,    // number of the last consultation launched, answered or not
    lastConsultAt: null,
    wroteEver: false,
    wroteSinceConsult: false,
    gateBlocks: 0,
    finalBlockIssued: false,
    pendingMoment: null,
    pending: {},      // tool_use_id -> { id, moment }
    agentUsage: {},   // agent_id -> token usage of the subagent
    advice: [],       // last answers: { toolUseId, moment, text, at }
  };
}

export function loadState(sessionId) {
  try {
    return { ...freshState(), ...JSON.parse(fs.readFileSync(statePath(sessionId), 'utf8')) };
  } catch {
    return freshState();
  }
}

export function saveState(sessionId, st) {
  const p = statePath(sessionId);
  const tmp = p + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, p);
}

export function logPath() {
  const d = path.join(dataDir(), 'log');
  fs.mkdirSync(d, { recursive: true });
  return path.join(d, 'consultations.jsonl');
}

export function appendLog(entry) {
  fs.appendFileSync(logPath(), JSON.stringify(entry) + '\n');
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

export function isAdvisorType(t) {
  return typeof t === 'string' && /(^|:)advisor$/.test(t);
}

// --- Shell command classification -----------------------------------------
// Returns true when the command MAY change state. When in doubt, true.

const READ_ONLY = new Set([
  'ls', 'll', 'dir', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'find', 'fd', 'pwd', 'echo', 'printf', 'wc', 'sort', 'uniq', 'cut', 'tr', 'which', 'where', 'whereis',
  'type', 'file', 'stat', 'tree', 'du', 'df', 'env', 'printenv', 'date', 'uname', 'whoami', 'hostname',
  'id', 'jq', 'yq', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum', 'basename', 'dirname', 'realpath',
  'readlink', 'cd', 'true', 'test', '[', 'nl', 'column', 'awk', 'sed', 'ps', 'top', 'free', 'lsof',
  // PowerShell
  'get-childitem', 'get-content', 'select-string', 'get-location', 'get-item', 'get-itemproperty',
  'test-path', 'resolve-path', 'get-command', 'get-process', 'get-date', 'write-output', 'measure-object',
  'select-object', 'where-object', 'format-list', 'format-table', 'out-string', 'gci', 'gc', 'sls',
]);

const GIT_READ_ONLY = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'grep', 'describe',
  'shortlog', 'reflog', 'cat-file', 'whatchanged', 'config',
]);

const VERSION_ONLY = /^(node|npm|npx|java|javac|mvn|gradle|python3?|pip3?|go|cargo|dotnet|flutter|dart|ng)\s+(-v|--version|-version|version)\s*$/i;

export function isStateChangingCommand(command) {
  if (!command || typeof command !== 'string') return true;
  const cmd = command.trim();
  if (!cmd) return false;
  // Redirecting to a file (not to /dev/null and not 2>&1) changes state.
  const withoutSafe = cmd.replace(/\d?>\s*&\s*\d/g, '').replace(/\d?>>?\s*\/dev\/null/g, '').replace(/\d?>\s*\$null/gi, '');
  if (/(^|[^<>-])>{1,2}/.test(withoutSafe)) return true;
  if (/\btee\b/.test(cmd)) return true;
  const segments = cmd.split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);
  for (const seg0 of segments) {
    let seg = seg0.replace(/^\(+/, '').replace(/^(\w+=\S*\s+)+/, '');
    if (VERSION_ONLY.test(seg)) continue;
    const words = seg.split(/\s+/);
    const first = (words[0] || '').toLowerCase().replace(/^.*[\\/]/, '');
    if (first === 'git') {
      // Skip global options such as -C dir and --no-pager.
      let i = 1;
      while (i < words.length && words[i].startsWith('-')) {
        if (words[i] === '-C' || words[i] === '-c') i += 2; else i += 1;
      }
      const sub = (words[i] || '').toLowerCase();
      if (sub === 'branch' && words.length <= i + 2 && !/-[dDmM]/.test(words.slice(i + 1).join(' '))) continue;
      if (sub === 'remote' && (words[i + 1] === '-v' || words.length === i + 1)) continue;
      if (sub === 'stash' && words[i + 1] === 'list') continue;
      if (sub === 'config' && !/--(get|list)|\s-l\b/.test(seg)) return true;
      if (GIT_READ_ONLY.has(sub)) continue;
      return true;
    }
    if (first === 'find' && /\s-(delete|exec|execdir|ok|fprint)/.test(seg)) return true;
    if (first === 'sed' && /\s-i/.test(seg)) return true;
    if (first === 'awk' && /system\(|print\s*>/.test(seg)) return true;
    if (READ_ONLY.has(first)) continue;
    return true;
  }
  return false;
}

export const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

export function toolChangesState(toolName, toolInput) {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (SHELL_TOOLS.has(toolName)) return isStateChangingCommand(toolInput && toolInput.command);
  return false;
}
