// Builds the advisor's context packet from a Claude Code JSONL transcript.
// Deterministic: no model is called.
//
// CLI usage (to test or compare):
//   node condense.mjs <transcript.jsonl> --moment plan|stuck|pivot|final
//        [--mode condensed|full] [--cwd <dir>] [--out <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { GATE_MISSING, GATE_RUNNING, isAdvisorType } from './lib.mjs';

// ---------------------------------------------------------------------------
// 1. Reading the transcript
// ---------------------------------------------------------------------------
// The transcript format is not a public API. Each line is a JSON object with a
// `type` ("user", "assistant", "system", ...) and, for messages, a `message` in
// the shape of the Anthropic API: { role, content }, where content is text or a
// list of text / thinking / tool_use / tool_result blocks.
// The reader is tolerant: it skips anything it does not recognize.

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text') return b.text || '';
      if (b && b.type === 'image') return '[image]';
      if (b && b.type === 'document') return '[document]';
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object' && content.text) return content.text;
  return '';
}

// A result that is a refusal of the plugin's own write gate, not a failure of the tool.
function isGateRefusal(text) {
  const why = text.match(/^PreToolUse:\S+ hook error: ([\s\S]*)/);
  return !!why && [GATE_MISSING, GATE_RUNNING].some((m) => why[1].startsWith(m));
}

// Claude Code reports the end of background work in the user's turn.
function isNotification(text, origin) {
  return text.startsWith('<task-notification>') && !(origin && origin.kind === 'human');
}

// Local commands that carry no request: /advisor, any other with no arguments
// (/clear, /model) and what they print. "/goal <condition>" is a request, and so
// are skills, which Claude Code writes with <command-message> first.
function isLocalCommand(text) {
  if (/^<local-command-std(out|err)>/.test(text)) return true;
  if (!/^<command-(name|message)>/.test(text)) return false;
  const name = (text.match(/<command-name>(.*?)<\/command-name>/) || [])[1];
  const args = ((text.match(/<command-args>([\s\S]*)<\/command-args>/) || [])[1] || '').trim();
  return name === '/advisor' || (text.startsWith('<command-name>') && !args);
}

// What a background subagent reports back: Claude Code writes it as a message from
// a "peer", in the middle of a turn or as a turn of its own, and points to it from
// the task notification. A subagent that hands nothing back leaves its last words
// in that notification instead.
const RESULT_RE = /\n?<result>([\s\S]*?)<\/result>/;
const NOT_A_REPORT_RE = /^This agent('s report was delivered to you|\s+has not reported yet)/;

function peerReport(text, origin) {
  if (!origin || origin.kind !== 'peer') return null;
  const message = text.match(/<agent-message[^>]*>([\s\S]*)<\/agent-message>/);
  if (!message) return null; // another session, not a subagent
  if (origin.handbackReportText) return origin.handbackReportText.trim();
  // The frame that Claude Code adds, and the indentation of every line under it.
  const framed = message[1].match(/^\s*\[Subagent hand-back\][^\n]*\n([\s\S]*)/);
  return (framed ? framed[1].replace(/^ {2}/gm, '') : message[1]).trim();
}

export function parseTranscript(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { events: [], bytes: 0 }; }
  const events = [];
  const seenTool = new Set();
  const seenText = new Set();
  const toolById = new Map();
  const agentCalls = new Map(); // subagent id -> the call that launched it
  const seenReport = new Set();
  let n = 0;
  const addReport = (agentId, text, ts) => {
    const call = agentCalls.get(agentId) || null;
    // withAdvice adds the advisor's own answers.
    if (!text || (call && isAdvisorType(call.input.subagent_type))) return;
    const key = agentId + ':' + text;
    if (seenReport.has(key)) return;
    seenReport.add(key);
    events.push({ kind: 'report', ts, text, agentId, call });
  };
  const addUserText = (raw, origin, ts) => {
    const text = raw.replace(REMINDER_RE, '').trim();
    if (!text || isLocalCommand(text)) return;
    if (!isNotification(text, origin)) { events.push({ kind: 'user', ts, text, n: ++n }); return; }
    const agentId = (text.match(/<task-id>(.*?)<\/task-id>/) || [])[1];
    const result = ((text.match(RESULT_RE) || [])[1] || '').trim();
    const reported = result && agentCalls.has(agentId) && !NOT_A_REPORT_RE.test(result);
    events.push({ kind: 'notice', ts, text: reported ? text.replace(RESULT_RE, '') : text });
    if (reported) addReport(agentId, result, ts);
  };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue; // subagent messages
    const ts = o.timestamp || null;

    if (o.type === 'system' && (o.subtype === 'compact_boundary' || /compact/i.test(o.content || ''))) {
      events.push({ kind: 'compact', ts, text: 'The session was compacted at this point.' });
      continue;
    }
    // What arrives in the middle of a turn is only here, never as a user message.
    const q = o.type === 'attachment' && o.attachment;
    if (q && q.type === 'queued_command') {
      const kind = q.origin && q.origin.kind;
      if (kind === 'human' || kind === 'task-notification') addUserText(textOf(q.prompt), q.origin, ts);
      else addReport(q.origin && q.origin.senderTaskId, peerReport(textOf(q.prompt), q.origin), ts);
      continue;
    }
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const msg = o.message || {};
    const content = msg.content;

    if (o.type === 'user') {
      if (o.isCompactSummary) {
        events.push({ kind: 'summary', ts, text: textOf(content) });
        continue;
      }
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === 'tool_result') {
            const tool = toolById.get(b.tool_use_id) || null;
            const agentId = o.toolUseResult && o.toolUseResult.agentId;
            if (agentId && tool && !agentCalls.has(agentId)) agentCalls.set(agentId, tool);
            const text = textOf(b.content);
            const blocked = !!b.is_error && isGateRefusal(text);
            if (blocked && tool) tool.blocked = true;
            events.push({ kind: 'result', ts, id: b.tool_use_id, isError: !!b.is_error && !blocked, blocked, text, tool });
          }
        }
      }
      const report = peerReport(textOf(content), o.origin);
      if (report !== null) { addReport(o.origin.senderTaskId, report, ts); continue; }
      if (o.isMeta) continue;
      addUserText(textOf(Array.isArray(content) ? content.filter((b) => b && b.type !== 'tool_result') : content), o.origin, ts);
      continue;
    }

    // assistant
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: textOf(content) }];
    blocks.forEach((b, i) => {
      if (!b) return;
      if (b.type === 'text' && b.text && b.text.trim()) {
        const key = (msg.id || '') + ':' + i + ':' + b.text.length + ':' + b.text.slice(0, 40);
        if (seenText.has(key)) return;
        seenText.add(key);
        events.push({ kind: 'assistant', ts, text: b.text.trim() });
      } else if (b.type === 'thinking' && b.thinking && b.thinking.trim()) {
        const key = 'th:' + (msg.id || '') + ':' + i + ':' + b.thinking.length;
        if (seenText.has(key)) return;
        seenText.add(key);
        events.push({ kind: 'thinking', ts, text: b.thinking.trim() });
      } else if (b.type === 'tool_use') {
        if (seenTool.has(b.id)) return;
        seenTool.add(b.id);
        const ev = { kind: 'tool', ts, id: b.id, name: b.name, input: b.input || {} };
        toolById.set(b.id, ev);
        events.push(ev);
      }
    });
  }
  return { events, bytes: Buffer.byteLength(raw) };
}

// ---------------------------------------------------------------------------
// 2. Trimming, with a reference to the full material
// ---------------------------------------------------------------------------

class Cutter {
  constructor(enabled) { this.enabled = enabled; this.sections = []; }
  cut(text, limit, headShare = 0.6) {
    text = text == null ? '' : String(text);
    if (!this.enabled || text.length <= limit) return text;
    const id = 'R' + (this.sections.length + 1);
    this.sections.push({ id, text });
    const head = Math.floor(limit * headShare);
    const tail = limit - head;
    const omitted = text.length - head - tail;
    return text.slice(0, head) +
      `\n[… trimmed ${id}: ${omitted} of ${text.length} characters omitted; full text under "=== ${id} ===" in the full material …]\n` +
      text.slice(text.length - tail);
  }
}

const TEST_RE = /\b(test|tests|pytest|jest|vitest|mocha|junit|mvn\s+(-\S+\s+)*(test|verify|install)|gradlew?\s+(\S+\s+)*(test|check|build)|go\s+test|cargo\s+test|dotnet\s+test|flutter\s+test|npm\s+(run\s+)?(test|ci)|yarn\s+test|pnpm\s+test|ng\s+test|tsc\b|eslint|lint)\b/i;

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const isEdit = (e) => e.kind === 'tool' && !e.blocked && EDIT_TOOLS.includes(e.name);

function shortArg(ev) {
  const i = ev.input || {};
  const v = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt || '';
  const s = String(v).replace(/\s+/g, ' ');
  return s.length > 140 ? s.slice(0, 140) + '…' : s;
}

function renderInput(ev, cutter, limitPerField) {
  const clone = {};
  for (const [k, v] of Object.entries(ev.input || {})) {
    clone[k] = typeof v === 'string' ? cutter.cut(v, limitPerField) : v;
  }
  let s = JSON.stringify(clone, null, 0);
  if (cutter.enabled && s.length > limitPerField * 3) s = cutter.cut(s, limitPerField * 3);
  return s;
}

// How many of the last subagent reports keep more text than the older ones.
const RECENT_REPORTS = 5;

// Character limits per kind of event.
const LIMITS = {
  plan:   { thinking: 6000, assistant: 4000, input: 800, result: 1500, error: 6000, report: 4000 },
  detail: { thinking: 6000, assistant: 4000, input: 2000, result: 1200, error: 8000, report: 4000 },
  tight:  { thinking: 2500, assistant: 2000, input: 400, result: 500, error: 3000, report: 1000 },
  none:   { thinking: Infinity, assistant: Infinity, input: Infinity, result: Infinity, error: Infinity, report: Infinity },
};

// Who reports: what it was launched for, its type and its call.
function reporter({ agentId, call }) {
  if (!call) return `background subagent ${agentId || ''}`.trim();
  const { description, subagent_type: type = call.input.skill } = call.input;
  const what = description ? ` "${String(description).replace(/\s+/g, ' ').replace(/[\[\]]/g, '').slice(0, 100)}"` : '';
  return `background subagent${what}${type ? ` (${type})` : ''} · call ${call.id.slice(-6)}`;
}

function renderEvent(ev, cutter, L) {
  switch (ev.kind) {
    case 'user': return `\n### User (message ${ev.n})\n${ev.text}\n`;
    case 'summary': return `\n### Compaction summary (written by Claude Code)\n${cutter.cut(ev.text, 4000)}\n`;
    case 'advice': return `\n[Advisor · moment: ${ev.moment || 'unknown'}] ${ev.text}\n`;
    case 'notice': return `\n[Background task] ${cutter.cut(ev.text, L.result)}\n`;
    // Indented, so that a heading inside a report does not pass for one of the packet.
    case 'report': return `\n[Report from ${reporter(ev)} · ${ev.text.length} chars]\n${cutter.cut(ev.text, ev.older ? LIMITS.tight.report : L.report).replace(/^(?=.)/gm, '  ')}\n`;
    case 'compact': return `\n— ${ev.text} —\n`;
    case 'assistant': return `\n[Executor] ${cutter.cut(ev.text, L.assistant)}\n`;
    case 'thinking': return `\n[Executor reasoning] ${cutter.cut(ev.text, L.thinking)}\n`;
    case 'tool': return `\n[Call ${ev.name} ${ev.id ? ev.id.slice(-6) : ''}] ${renderInput(ev, cutter, L.input)}\n`;
    case 'result': {
      const tag = ev.isError ? 'ERROR' : (ev.blocked ? 'blocked by the advisor gate' : 'ok');
      const limit = ev.isError ? L.error : L.result;
      const body = ev.text ? cutter.cut(ev.text, limit, ev.isError ? 0.5 : 0.6) : '(no output)';
      return `[Result ${ev.id ? ev.id.slice(-6) : ''} · ${tag} · ${ev.text.length} chars]\n${body}\n`;
    }
    default: return '';
  }
}

function oneLiner(ev) {
  if (ev.kind === 'tool') return `- ${ev.name}: ${shortArg(ev)}${ev.blocked ? ' (blocked until the advisor was consulted)' : ''}`;
  if (ev.kind === 'notice') {
    const summary = (ev.text.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1] || ev.text;
    return `- Background task: ${summary.replace(/\s+/g, ' ').trim().slice(0, 160)}`;
  }
  if (ev.kind === 'report') return `- Report from ${reporter(ev)}: see above`;
  if (ev.kind === 'result' && ev.isError) return `  ↳ ERROR: ${ev.text.replace(/\s+/g, ' ').slice(0, 160)}`;
  if (ev.kind === 'advice') return `- Advisor answered (moment: ${ev.moment || 'unknown'}): ${ev.text.replace(/\s+/g, ' ')}`;
  return null;
}

function errorSignature(text) {
  return (text || '').split('\n').find((l) => l.trim()) // first non-empty line
    ?.replace(/[^\s:()'"]*[\\/][^\s:()'"]*/g, '<path>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .trim()
    .slice(0, 160) || '(empty error)';
}

function git(cwd, args, max = 2_000_000) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', maxBuffer: max, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { return null; }
}

// The repository as it is now, untrimmed. It can be saved and rendered later.
export function gitSnapshot(cwd, moment) {
  if (!cwd) return null;
  const branch = (git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim() || null;
  if (moment !== 'final' || git(cwd, ['rev-parse', '--is-inside-work-tree']) === null) return { branch, changes: null };
  const status = git(cwd, ['status', '--porcelain']) || '';
  const hasHead = git(cwd, ['rev-parse', '--verify', 'HEAD']) !== null;
  const diff = hasHead ? git(cwd, ['diff', 'HEAD']) : ((git(cwd, ['diff', '--cached']) || '') + (git(cwd, ['diff']) || ''));
  // New untracked files: their content does not show up in git diff.
  const untracked = [];
  for (const rel of status.split('\n').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).trim()).slice(0, 15)) {
    const abs = path.join(cwd, rel.replace(/^"|"$/g, ''));
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 200000) { untracked.push({ rel, note: st.isFile() ? st.size + ' bytes, not included' : 'folder' }); continue; }
      const text = fs.readFileSync(abs, 'utf8');
      untracked.push(/\u0000/.test(text) ? { rel, note: 'binary' } : { rel, text });
    } catch { /* ignore */ }
  }
  return { branch, changes: { status, hasHead, diff, untracked } };
}

function gitSection(repo, cutter) {
  if (!repo || !repo.changes) return null;
  const { status, hasHead, diff, untracked } = repo.changes;
  const out = [];
  out.push('#### git status --porcelain\n```\n' + (status.trim() || '(no changes)') + '\n```');
  if (diff && diff.trim()) out.push('#### git diff' + (hasHead ? ' HEAD' : '') + '\n```diff\n' + cutter.cut(diff, 40000, 0.7) + '\n```');
  let budget = 30000;
  for (const { rel, note, text } of untracked) {
    if (note) { out.push(`#### New: ${rel} (${note})`); continue; }
    const piece = cutter.cut(text, Math.min(8000, Math.max(800, budget)));
    budget -= piece.length;
    out.push(`#### New: ${rel}\n\`\`\`\n${piece}\n\`\`\``);
  }
  return out.join('\n\n');
}

// ---------------------------------------------------------------------------
// 3. Packets per moment
// ---------------------------------------------------------------------------

function userBlock(events) {
  const users = events.filter((e) => e.kind === 'user' || e.kind === 'summary');
  if (!users.length) return '## User requests\n(none found in the transcript)\n';
  return '## User requests (complete)\n' + users.map((e) =>
    e.kind === 'summary' ? `\n### Compaction summary\n${e.text}\n` : `\n### Message ${e.n}\n${e.text}\n`).join('');
}

function walkthrough(events, cutter, L, title = '## Session walkthrough') {
  return title + '\n' + events.filter((e) => e.kind !== 'user').map((e) => renderEvent(e, cutter, L)).join('');
}

function compactList(events, title) {
  // Results of parallel calls arrive after all of them: put each error under its call.
  const calls = new Set(events.filter((e) => e.kind === 'tool').map((e) => e.id));
  const errors = new Map();
  const rest = events.filter((e) => {
    if (e.kind !== 'result' || !e.isError || !calls.has(e.id)) return true;
    errors.set(e.id, e);
    return false;
  });
  const lines = rest.flatMap((e) => (e.kind === 'tool' && errors.has(e.id) ? [e, errors.get(e.id)] : [e])).map(oneLiner).filter(Boolean);
  return lines.length ? `${title}\n${lines.join('\n')}\n` : '';
}

// Reports whose place in the walkthrough is a single line.
function reportSection(events, cutter) {
  const reports = events.filter((e) => e.kind === 'report');
  if (!reports.length) return '';
  return '## Reports from background subagents\n' + reports.map((e) => renderEvent(e, cutter, LIMITS.detail)).join('');
}

function lastUserIndex(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === 'user') return i;
  return -1;
}

function repeatedErrors(events) {
  const counts = new Map();
  for (const e of events) if (e.kind === 'result' && e.isError) {
    const s = errorSignature(e.text);
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!rows.length) return '## Errors\nNo tool result is marked as an error.\n';
  return '## Errors grouped by signature (first line, normalized)\n' +
    rows.map(([s, c]) => `- ${c}× ${s}`).join('\n') + '\n';
}

function stuckWindow(events) {
  const errIdx = [];
  events.forEach((e, i) => { if (e.kind === 'result' && e.isError) errIdx.push(i); });
  if (!errIdx.length) return Math.max(0, events.length - 30);
  const firstOfLast = errIdx[Math.max(0, errIdx.length - 4)];
  let start = firstOfLast;
  // Step back to include the calls and reasoning that led to it.
  let back = 0;
  while (start > 0 && back < 4) { start--; if (events[start].kind !== 'result') back++; }
  return start;
}

function header(moment, mode, meta) {
  return [
    `# Advisor packet — moment: ${moment}`,
    '',
    `Built by a script from the transcript, with no model (${mode} mode). Everything below is quoted material from the session.`,
    meta.cwd ? `Working directory: ${meta.cwd}` : null,
    meta.branch ? `Git branch: ${meta.branch}` : null,
    `Session events: ${meta.counts}`,
    '',
  ].filter((l) => l !== null).join('\n');
}

// The events before a call, or null if the transcript does not hold it yet.
export function eventsBefore(events, toolUseId) {
  const i = events.findIndex((e) => e.kind === 'tool' && e.id === toolUseId);
  return i < 0 ? null : events.slice(0, i);
}

// Adds the advisor's earlier answers where they reached the session. When the
// executor waited for one, it takes the place of the result of its call.
export function withAdvice(events, advice = []) {
  // A notification can repeat an answer that is about to be added, and so can a
  // report whose call is not in the transcript.
  const out = events.filter((e) => !advice.some((a) =>
    (e.kind === 'notice' && e.text.includes(a.text)) || (e.kind === 'report' && e.text === a.text.trim())));
  for (const { toolUseId, moment, text, at } of advice) {
    const ev = { kind: 'advice', ts: at, moment, text };
    const own = out.findIndex((e) => e.kind === 'result' && e.id === toolUseId && e.text.includes(text));
    if (own >= 0) { out[own] = ev; continue; }
    const next = out.findIndex((e) => e.ts && Date.parse(e.ts) > Date.parse(at));
    out.splice(next < 0 ? out.length : next, 0, ev);
  }
  return out;
}

export function buildPacket({ events, moment = 'plan', mode = 'condensed', cwd = null, repo = gitSnapshot(cwd, moment) }) {
  const condensed = mode !== 'full';
  const cutter = new Cutter(condensed);
  const counts = (() => {
    const c = { user: 0, tool: 0, result: 0, error: 0 };
    for (const e of events) {
      if (e.kind === 'user') c.user++;
      if (e.kind === 'tool') c.tool++;
      if (e.kind === 'result') { c.result++; if (e.isError) c.error++; }
    }
    return `${c.user} user messages, ${c.tool} tool calls, ${c.error} errors`;
  })();
  const parts = [header(moment, condensed ? 'condensed' : 'full', { cwd, branch: repo && repo.branch, counts })];

  if (!condensed) {
    // Full mode: the whole session, untrimmed. Used to compare costs.
    parts.push(userBlock(events));
    parts.push(walkthrough(events, cutter, LIMITS.none));
    if (moment === 'final') { const g = gitSection(repo, cutter); if (g) parts.push('## Repository changes\n' + g); }
    return finish(parts, cutter);
  }

  const olderReports = new Set(events.filter((e) => e.kind === 'report').slice(0, -RECENT_REPORTS));
  events = events.map((e) => (olderReports.has(e) ? { ...e, older: true } : e));

  parts.push(userBlock(events));

  if (moment === 'plan') {
    // Task and exploration. In a long session the oldest part is trimmed harder.
    const recentFrom = Math.max(0, events.length - 40);
    const older = events.slice(0, recentFrom);
    const recent = events.slice(recentFrom);
    if (older.length) parts.push(walkthrough(older, cutter, LIMITS.tight, '## Earlier walkthrough (trimmed harder)'));
    parts.push(walkthrough(recent, cutter, LIMITS.plan, older.length ? '## Recent walkthrough' : '## Session walkthrough'));
  } else if (moment === 'stuck' || moment === 'pivot') {
    parts.push(repeatedErrors(events));
    const start = stuckWindow(events);
    if (moment === 'pivot') {
      // The original plan: the first reasoning or text after the last request.
      const lu = lastUserIndex(events);
      const firstPlan = events.slice(lu + 1).find((e) => e.kind === 'thinking' || e.kind === 'assistant');
      if (firstPlan) parts.push('## Executor\'s initial approach after the last request\n' + cutter.cut(firstPlan.text, 6000) + '\n');
    }
    parts.push(reportSection(events.slice(0, start), cutter));
    parts.push(compactList(events.slice(0, start), '## Earlier walkthrough (one line per call)'));
    parts.push(walkthrough(events.slice(start), cutter, LIMITS.detail, '## History of the problem and the attempts (detailed)'));
  } else if (moment === 'final') {
    // Requirements (above), earlier guidance, the executor's closing words, changes, tests.
    const advice = events.filter((e) => e.kind === 'advice');
    if (advice.length) parts.push('## Previous advisor guidance\n' + advice.map((e) => renderEvent(e, cutter, LIMITS.detail)).join(''));

    parts.push(reportSection(events, cutter));

    let lastTool = -1;
    events.forEach((e, i) => { if (e.kind === 'tool') lastTool = i; });
    const closing = events.slice(lastTool + 1).filter((e) => e.kind === 'assistant' || e.kind === 'thinking');
    const lastTexts = closing.length ? closing : events.filter((e) => e.kind === 'assistant').slice(-2);
    if (lastTexts.length) parts.push('## What the executor said last\n' + lastTexts.map((e) => renderEvent(e, cutter, LIMITS.detail)).join(''));

    const touched = new Map();
    for (const e of events) if (isEdit(e)) {
      const f = e.input.file_path || e.input.notebook_path || '(no path)';
      touched.set(f, (touched.get(f) || 0) + 1);
    }
    if (touched.size) parts.push('## Files touched with edit tools\n' + [...touched].map(([f, c]) => `- ${f} (${c} ${c === 1 ? 'time' : 'times'})`).join('\n') + '\n');

    const g = gitSection(repo, cutter);
    if (g) parts.push('## Repository changes\n' + g + '\n');
    else {
      const edits = events.filter((e) => isEdit(e));
      parts.push('## Changes (not a git repository; the edits are shown)\n' + edits.map((e) => renderEvent(e, cutter, LIMITS.detail)).join(''));
    }

    const tests = [];
    for (const e of events) {
      if (e.kind === 'result' && !e.blocked && e.tool && ['Bash', 'PowerShell'].includes(e.tool.name) && TEST_RE.test(e.tool.input.command || '')) tests.push(e);
    }
    if (tests.length) {
      parts.push('## Tests and checks (last 3)\n' + tests.slice(-3).map((e) =>
        `\n[Command] ${e.tool.input.command}\n[Result · ${e.isError ? 'ERROR' : 'ok'} · ${e.text.length} chars]\n${cutter.cut(e.text, e.isError ? 8000 : 4000, 0.25)}\n`).join(''));
    } else {
      parts.push('## Tests and checks\nNo test, build or lint command was found in the session.\n');
    }

    const recentErrors = events.slice(-20).filter((e) => e.kind === 'result' && e.isError);
    if (recentErrors.length) parts.push('## Errors in the last 20 events\n' + recentErrors.map((e) => renderEvent(e, cutter, LIMITS.detail)).join(''));
    parts.push(compactList(events.map((e) => (e.kind === 'advice' ? { ...e, text: 'see above' } : e)), '## Full walkthrough (one line per call)'));
  }

  return finish(parts, cutter);
}

function finish(parts, cutter) {
  const packet = parts.filter(Boolean).join('\n');
  const full = cutter.sections.length
    ? '# Full material of the trimmed sections\n\n' + cutter.sections.map((s) => `=== ${s.id} ===\n${s.text}\n`).join('\n')
    : '# Full material\n\nNothing was trimmed in this packet.\n';
  return { packet, full, trimmed: cutter.sections.length };
}

export function estimateTokens(chars) {
  // Approximation: about 3.6 characters per token in mixed prose and code.
  return Math.ceil(chars / 3.6);
}

// Renders the whole session untrimmed: the cost reference for the
// "full transcript" even when the mode is condensed.
export function fullRenderChars(events) {
  return buildPacket({ events, moment: 'plan', mode: 'full', cwd: null }).packet.length;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
  if (!file) {
    console.error('Usage: node condense.mjs <transcript.jsonl> --moment plan|stuck|pivot|final [--mode condensed|full] [--cwd dir] [--out dir]');
    process.exit(1);
  }
  const { events, bytes } = parseTranscript(file);
  const moment = opt('moment', 'plan');
  const res = buildPacket({ events, moment, mode: opt('mode', 'condensed'), cwd: opt('cwd', null) });
  const outDir = opt('out', null);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `packet-${moment}.md`), res.packet);
    fs.writeFileSync(path.join(outDir, `full-${moment}.md`), res.full);
  } else {
    process.stdout.write(res.packet);
  }
  const fullChars = fullRenderChars(events);
  console.error(`transcript: ${bytes} bytes · packet: ${res.packet.length} chars (~${estimateTokens(res.packet.length)} tokens) · whole session: ${fullChars} chars (~${estimateTokens(fullChars)} tokens) · trims: ${res.trimmed}`);
}
