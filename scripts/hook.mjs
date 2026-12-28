// Entry point for every rogue-advisor hook.
// Usage: node hook.mjs <event>   (the hook's JSON input arrives on stdin)
import fs from 'node:fs';
import path from 'node:path';
import {
  readStdinJson, options, loadState, saveState, freshState, appendLog, emit, dataDir,
  isAdvisorType, toolChangesState, parseMoment, withStateLock, GATE_MISSING, GATE_RUNNING,
} from './lib.mjs';
import { parseTranscript, buildPacket, eventsBefore, withAdvice, gitSnapshot, estimateTokens, fullRenderChars } from './condense.mjs';

const AGENT = 'rogue-advisor:advisor';

// A background consultation that never reports back stops counting after this.
const PENDING_MAX_MS = 10 * 60 * 1000;
// After this many consultations in a row with no answer, stop insisting.
const MAX_FAILED = 2;
// How long the advisor's first Read waits for the response that launched it.
const RESPONSE_WAIT_MS = 2000;
// How long a stopped advisor's transcript is given to show its answer.
const TRANSCRIPT_WAIT_MS = 1000;
// How many of its earlier answers the advisor sees.
const MAX_ADVICE = 5;

// What Claude Code returns for a foreground subagent that handed its report back
// as a message. It only points to the report, so it is never the answer.
const HANDBACK_NOTICE = /^This agent's report was delivered to you as a message\b/;

// Accepts the English verdicts and their Spanish equivalents.
const VERDICTS = { CONTINUE: 'CONTINUE', ADJUST: 'ADJUST', CHANGE: 'CHANGE', SEGUIR: 'CONTINUE', AJUSTAR: 'ADJUST', CAMBIAR: 'CHANGE' };

const RULES = `The rogue-advisor plugin is active in this session. The ${AGENT} subagent is a read-only reviewer that runs on a stronger model and sees the session as a packet condensed by a script.

This project's rule for when to consult the advisor (adapted from Anthropic's guidance for its advisor tool):
- Before substantive work: before writing, before committing to an interpretation and before building on an assumption. Orienting first (finding files, reading, seeing what is there) is not substantive work; writing, editing and declaring an answer are.
- When the task looks complete. Before that consultation the deliverable is saved: file written, result saved or change committed.
- When stuck: errors recurring, an approach that does not converge, or results that do not fit.
- When considering a change of approach.
- On tasks longer than a few steps, at least one consultation before committing to an approach and one before declaring done. On short reactive tasks, where the next action is dictated by the output just read, more consultations are not needed.

How to treat the guidance:
- It carries serious weight. When a step fails in practice, or primary-source evidence contradicts a specific claim (the file says X, the documentation states Y), adapt. A passing self-test is not evidence that the guidance is wrong: it shows that the test does not check what the guidance is checking.
- When data already retrieved points one way and the advisor points another, do not switch silently. State the conflict in the visible text of the response ("I found X, the advisor suggests Y, which constraint breaks the tie?") and consult once more with "moment: pivot" in that same response. The advisor reads that text in its packet; text inside the call is discarded.

How to consult: the Agent tool with subagent_type "${AGENT}" and a prompt that contains only the moment, one of "moment: plan", "moment: stuck", "moment: pivot" or "moment: final". A hook builds the context and replaces the rest of the prompt, so no questions are added. The answer starts with VERDICT: CONTINUE, ADJUST or CHANGE, followed by short guidance.`;

const ENFORCED = `

A hook blocks the first write (Edit, Write or a state-changing command) until there has been a consultation, and stopping a task that made writes asks for a final consultation.`;

const event = process.argv[2];
const input = await readStdinJson();
const opts = options();
const sid = input.session_id || 'no-session';

try {
  switch (event) {
    case 'session-start': withStateLock(sid, onSessionStart); break;
    case 'prompt': withStateLock(sid, onPrompt); break;
    case 'gate': withStateLock(sid, onGate); break;
    case 'post-write': withStateLock(sid, onPostWrite); break;
    case 'pre-agent': onPreAgent(); break;
    case 'pre-read': await onPreRead(); break;
    case 'post-agent': if (withStateLock(sid, onPostAgent)) await waitForAnswer(); break;
    case 'subagent-stop': await onSubagentStop(); break;
    case 'stop': withStateLock(sid, onStop); break;
    default: break;
  }
} catch (err) {
  // A plugin failure must never block the work: log it and move on.
  try {
    fs.appendFileSync(path.join(dataDir(), 'errors.log'), `${new Date().toISOString()} ${event} ${err && err.stack || err}\n`);
  } catch { /* nothing */ }
}
process.exit(0);

// ---------------------------------------------------------------------------

function onSessionStart() {
  const st = loadState(sid);
  if (input.source === 'startup' || input.source === 'clear') saveState(sid, freshState());
  else saveState(sid, st);
  if (opts.injectRules) {
    emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: opts.enforce ? RULES + ENFORCED : RULES } });
  }
}

function onPrompt() {
  // Background work, the advisor's included, reports back through this same event.
  if (/^\s*<(task-notification|agent-message)[\s>]/.test(input.prompt || '')) return;
  const st = loadState(sid);
  st.consultedSincePrompt = false;
  st.finalBlocks = 0;
  st.finalBlockIssued = false;
  st.gateBlocks = 0;
  saveState(sid, st);
}

function consulted(st) {
  return opts.scope === 'prompt' ? !!st.consultedSincePrompt : st.consults > 0;
}

function onGate() {
  if (input.agent_id) return;            // main session only
  if (!opts.enforce) return;
  if (!toolChangesState(input.tool_name, input.tool_input)) return;
  const st = loadState(sid);
  if (consulted(st)) return;
  if (running(st)) {
    // Not counted toward the escape hatch: the answer is still on its way.
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          GATE_RUNNING + ' Wait for it, then repeat this write. There is no need to consult again.',
      },
    });
    return;
  }
  if ((st.gateBlocks || 0) >= 3 || (st.failedConsults || 0) >= MAX_FAILED) {
    // Escape hatch: after 3 blocks without a consultation, or an advisor that
    // keeps failing, do not lock the session.
    appendLog({ type: 'gate_bypass', ts: new Date().toISOString(), session: sid, tool: input.tool_name });
    return;
  }
  st.gateBlocks = (st.gateBlocks || 0) + 1;
  st.pendingMoment = 'plan';
  saveState(sid, st);
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        `${GATE_MISSING} The project rule asks for a consultation first: the Agent tool with subagent_type "${AGENT}" and the prompt "moment: plan". After reading its guidance, this write can be repeated.`,
    },
  });
}

function onPostWrite() {
  if (input.agent_id) return;
  if (!toolChangesState(input.tool_name, input.tool_input)) return;
  const st = loadState(sid);
  st.wroteEver = true;
  st.wroteSinceConsult = true;
  st.writeSeq = (st.writeSeq || 0) + 1;
  st.finalBlockIssued = false;
  saveState(sid, st);
}

function autoMoment(st, events) {
  if (st.pendingMoment) return st.pendingMoment;
  if (!st.wroteEver) return 'plan';
  const recent = events.filter((e) => e.kind === 'result').slice(-8);
  if (recent.filter((e) => e.isError).length >= 2) return 'stuck';
  return 'pivot';
}

function packetDir() {
  const base = input.scratchpad_dir
    ? path.join(input.scratchpad_dir, 'advisor')
    : path.join(dataDir(), 'packets', String(sid).replace(/[^A-Za-z0-9_-]/g, '-'));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

// Each launch takes its own number, even if an earlier one failed or is still
// running: the packet is named after it. The count covers states saved by 0.1.0.
function reserveNumber() {
  const st = loadState(sid);
  const n = Math.max(st.lastNumber, (st.consults || 0) + Object.keys(st.pending || {}).length) + 1;
  st.lastNumber = n;
  saveState(sid, st);
  return { st, n };
}

function onPreAgent() {
  const ti = input.tool_input || {};
  if (!isAdvisorType(ti.subagent_type)) return;
  const { events: all, bytes } = parseTranscript(input.transcript_path);
  // Claude Code can hold back the response that made this call for as long as
  // this hook runs, so waiting here is useless. When it is missing, this packet
  // is a fallback and onPreRead builds the real one.
  const before = eventsBefore(all, input.tool_use_id);
  const events = before || all;
  const { st, n } = withStateLock(sid, reserveNumber);
  const moment = parseMoment(ti.prompt) || autoMoment(st, events);
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || null;
  const repo = gitSnapshot(cwd, moment);

  const id = `${String(sid).slice(0, 8)}-${n}-${Date.now().toString(36)}`;
  const dir = packetDir();
  // The Read hook in hooks.json finds packets by this name.
  const packetFile = path.join(dir, `consultation-${n}-${moment}-packet.md`);
  const fullFile = path.join(dir, `consultation-${n}-${moment}-full.md`);
  const repoFile = path.join(dir, `consultation-${n}-${moment}-repo.json`);

  const entry = {
    type: 'consultation', id, ts: new Date().toISOString(), session: sid, cwd, moment,
    moment_source: parseMoment(ti.prompt) ? 'executor' : (st.pendingMoment ? 'hook' : 'automatic'),
    mode: opts.mode, model_requested: opts.model, packet_file: packetFile,
  };
  writePacket({ entry, fullFile, events: withAdvice(events, st.advice), repo, bytes, complete: !!before });
  if (!before) fs.writeFileSync(repoFile, JSON.stringify(repo));

  // Loaded again: other hooks may have changed the state meanwhile.
  withStateLock(sid, () => {
    const now = loadState(sid);
    now.pending = now.pending || {};
    now.pending[input.tool_use_id || id] = {
      id, moment, dir, n, startedAt: Date.now(),
      ...(before ? {} : { rebuild: { entry, fullFile, repoFile, advice: st.advice } }),
    };
    saveState(sid, now);
  });

  const prompt = [
    `Advisor consultation. Moment: ${moment}.`,
    `Condensed packet: ${packetFile}`,
    `Full material of what was trimmed: ${fullFile}`,
    input.transcript_path ? `Original transcript (only if truly needed): ${input.transcript_path}` : null,
    '',
    'Read the packet with Read and answer as your instructions say. The executor asks you no questions: any text of its own in this call was discarded.',
    `(Advisor: keep the guidance under ${Math.round(opts.maxWords * 0.8)} words, after the VERDICT line.)`,
  ].filter((l) => l !== null).join('\n');

  const updated = { ...ti, prompt, model: opts.model, description: ti.description || `Advisor: ${moment}` };
  if ('run_in_background' in updated) updated.run_in_background = false;

  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'Advisor consultation with a packet built by the plugin',
      updatedInput: updated,
    },
  });
}

// Writes the packet and its full material, and logs its size. A second line with
// the same id replaces the first one in the report.
function writePacket({ entry, fullFile, events, repo, bytes, complete }) {
  const { moment, mode, cwd } = entry;
  const res = buildPacket({ events, moment, mode, cwd, repo });
  for (const [file, text] of [[fullFile, res.full], [entry.packet_file, res.packet]]) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  }
  const fullChars = mode === 'full' ? res.packet.length : fullRenderChars(events);
  appendLog({
    ...entry,
    packet_chars: res.packet.length, packet_tokens_est: estimateTokens(res.packet.length),
    session_full_chars: fullChars, session_full_tokens_est: estimateTokens(fullChars),
    transcript_bytes: bytes, trimmed_sections: res.trimmed, packet_complete: complete,
  });
}

// The advisor opens its packet. By now Claude Code has written the response that
// launched it, so the packet is rebuilt with it before the Read goes through.
async function onPreRead() {
  if (!isAdvisorType(input.agent_type)) return;
  const wanted = path.resolve((input.tool_input && input.tool_input.file_path) || '');
  const found = Object.entries(withStateLock(sid, () => loadState(sid)).pending || {})
    .find(([, p]) => p.rebuild && path.relative(p.rebuild.entry.packet_file, wanted) === '');
  if (!found) return;
  const [toolUseId, { rebuild }] = found;

  const deadline = Date.now() + RESPONSE_WAIT_MS;
  let size = -1, before = null, bytes = 0;
  for (;;) {
    let now = -1;
    try { now = fs.statSync(input.transcript_path).size; } catch { /* not there */ }
    if (now !== size) {
      size = now;
      const read = parseTranscript(input.transcript_path);
      bytes = read.bytes;
      before = eventsBefore(read.events, toolUseId);
    }
    if (before || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  try {
    // Without the response the first packet stays as it was.
    if (before) {
      const repo = JSON.parse(fs.readFileSync(rebuild.repoFile, 'utf8'));
      writePacket({ entry: rebuild.entry, fullFile: rebuild.fullFile, events: withAdvice(before, rebuild.advice), repo, bytes, complete: true });
    }
  } finally {
    fs.rmSync(rebuild.repoFile, { force: true });
    withStateLock(sid, () => {
      const st = loadState(sid);
      if (!st.pending[toolUseId]) return;
      delete st.pending[toolUseId].rebuild;
      saveState(sid, st);
    });
  }
}

function sumUsage(file) {
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, requests: 0 };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const seen = new Set();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const m = o.message;
    if (o.type !== 'assistant' || !m || !m.usage) continue;
    const key = m.id || o.uuid;
    if (seen.has(key)) continue;
    seen.add(key);
    usage.requests++;
    for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) usage[k] += m.usage[k] || 0;
  }
  usage.total = usage.input_tokens + usage.output_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;
  return usage;
}

// Is a background consultation still expected to answer?
function running(st) {
  return Object.values(st.pending || {}).some((p) => p.agentId && Date.now() - p.startedAt < PENDING_MAX_MS);
}

// The advisor's answer as recorded in its own transcript: the SubagentHandback
// report, or its last text when it did not use that tool. A text that leads to a
// call is not an answer: those are returned apart, in `passing`.
function readAdvice(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { advice: '', handedBack: false, passing: [], toolUses: null, last: null }; }
  let handback = '', text = '', toolUses = 0, last = null;
  const passing = [];
  for (const line of raw.split('\n')) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    const m = o.message;
    if (o.type !== 'assistant' || !m) continue;
    if (m.usage) last = m.usage;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text' && b.text) {
        // The call that follows may not be written yet, but the reason to stop is.
        if (m.stop_reason === 'tool_use') passing.push(b.text.trim());
        else text = b.text;
      }
      if (b.type !== 'tool_use') continue;
      if (text) passing.push(text.trim());
      text = '';
      if (b.name === 'SubagentHandback') handback = (b.input && b.input.message) || '';
      else toolUses++;
    }
  }
  return { advice: (handback || text).trim(), handedBack: !!handback.trim(), passing, toolUses, last };
}

async function onSubagentStop() {
  if (!isAdvisorType(input.agent_type)) return;
  const file = input.agent_transcript_path;
  if (!file) return;
  // The transcript is written asynchronously.
  const deadline = Date.now() + TRANSCRIPT_WAIT_MS;
  let answer = readAdvice(file);
  while (!answer.advice && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    answer = readAdvice(file);
  }
  if (!answer.advice) {
    // Of an advisor that was cut off, this can also be a text that led to a call.
    const said = (input.last_assistant_message || '').trim();
    if (!answer.passing.includes(said)) answer.advice = said;
  }
  const usage = sumUsage(file);
  withStateLock(sid, () => storeRun(answer, usage));
}

function storeRun(answer, usage) {
  const st = loadState(sid);
  const found = Object.entries(st.pending || {}).find(([, p]) => p.agentId === input.agent_id);
  const last = answer.last;
  const done = {
    advice: answer.advice,
    handedBack: answer.handedBack,
    passing: answer.passing,
    usage,
    toolUses: answer.toolUses,
    finalRequestTokens: last
      ? ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((t, k) => t + (last[k] || 0), 0)
      : null,
  };
  if (found) {
    const [key, pend] = found;
    delete st.pending[key];
    finishBackground(st, pend, done, key);
  } else {
    // PostToolUse has not run yet: keep the run for it.
    st.agentUsage = st.agentUsage || {};
    st.agentUsage[input.agent_id] = usage;
    st.agentDone = st.agentDone || {};
    st.agentDone[input.agent_id] = done;
  }
  saveState(sid, st);
}

function finishBackground(st, pend, done, toolUseId) {
  record(st, pend, {
    advice: done.advice,
    usage: done.usage,
    resolvedModel: pend.resolvedModel,
    durationMs: Date.now() - pend.startedAt,
    toolUses: done.toolUses,
    finalRequestTokens: done.finalRequestTokens,
  }, toolUseId);
  settle(st, done.advice, (st.writeSeq || 0) !== pend.writeSeq);
}

// Without an answer there was no review: the gate stays closed. The count
// survives new prompts, which the hand-back itself triggers.
function settle(st, advice, wroteMeanwhile) {
  if (!advice) {
    st.failedConsults = (st.failedConsults || 0) + 1;
    return;
  }
  markConsulted(st);
  st.wroteSinceConsult = wroteMeanwhile;
}

function record(st, pend, run, toolUseId) {
  const vm = run.advice.match(/(?:VERDICT|VEREDICTO):\s*(CONTINUE|ADJUST|CHANGE|SEGUIR|AJUSTAR|CAMBIAR)/i);
  const verdict = vm ? VERDICTS[vm[1].toUpperCase()] : null;

  let adviceFile = null;
  if (pend && pend.dir && run.advice) {
    adviceFile = path.join(pend.dir, `consultation-${pend.n}-${pend.moment}-answer.md`);
    try { fs.writeFileSync(adviceFile, run.advice); } catch { adviceFile = null; }
  }

  if (run.advice) {
    const given = { toolUseId, moment: pend ? pend.moment : null, text: run.advice, at: new Date().toISOString() };
    st.advice = [...st.advice, given].slice(-MAX_ADVICE);
  }

  appendLog({
    type: 'result', id: (pend && pend.id) || null, ts: new Date().toISOString(), session: sid,
    moment: pend ? pend.moment : null, verdict,
    changed_course_suggested: verdict ? verdict !== 'CONTINUE' : null,
    resolved_model: run.resolvedModel || null, duration_ms: run.durationMs ?? null,
    tool_uses: run.toolUses ?? null, final_request_tokens: run.finalRequestTokens ?? null,
    run_usage: run.usage, advice_chars: run.advice.length, advice_file: adviceFile,
  });
}

function markConsulted(st) {
  st.consults = (st.consults || 0) + 1;
  st.failedConsults = 0;
  st.consultedSincePrompt = true;
  st.lastConsultAt = new Date().toISOString();
  st.pendingMoment = null;
  st.gateBlocks = 0;
}

// Returns true when the answer of a background launch is worth waiting for.
function onPostAgent() {
  const ti = input.tool_input || {};
  if (!isAdvisorType(ti.subagent_type)) return false;
  const st = loadState(sid);
  const tr = input.tool_response || {};
  let pend = (st.pending || {})[input.tool_use_id] || null;

  // A background launch carries no answer: SubagentStop brings it later.
  if (tr.isAsync || tr.status === 'async_launched') {
    if (!tr.agentId) {
      // Nothing can tie an answer to this launch, so it is neither a review nor a failure.
      delete st.pending[input.tool_use_id];
      saveState(sid, st);
      return false;
    }
    // The hook on the call failed, so there is no packet, but the answer still counts.
    if (!pend) pend = st.pending[input.tool_use_id] = { moment: parseMoment(ti.prompt), startedAt: Date.now() };
    Object.assign(pend, { agentId: tr.agentId, resolvedModel: tr.resolvedModel || null, writeSeq: st.writeSeq || 0 });
    const done = st.agentDone && st.agentDone[tr.agentId];
    if (done) {
      delete st.pending[input.tool_use_id];
      delete st.agentDone[tr.agentId];
      delete st.agentUsage[tr.agentId];
      finishBackground(st, pend, done, input.tool_use_id);
    }
    saveState(sid, st);
    return true;
  }
  if (pend) delete st.pending[input.tool_use_id];

  const returned = Array.isArray(tr.content)
    ? tr.content.map((b) => (b && b.text) || '').join('\n')
    : (typeof tr === 'string' ? tr : '');
  const file = tr.agentId && input.transcript_path
    ? input.transcript_path.replace(/\.jsonl$/, '') + `/subagents/agent-${tr.agentId}.jsonl` : null;
  // Of an advisor that was cut off, the result can be a text that led to a call.
  const own = (tr.agentId && st.agentDone && st.agentDone[tr.agentId]) || (file && readAdvice(file)) || { advice: '', passing: [] };
  const said = returned.trim();
  // A report that was handed back is the answer, whatever the result says about it.
  const usable = said && !own.handedBack && !own.passing.includes(said) && !HANDBACK_NOTICE.test(said);
  const advice = usable ? said : own.advice;

  let usage = tr.agentId && st.agentUsage ? st.agentUsage[tr.agentId] : null;
  if (!usage && file) usage = sumUsage(file);
  if (tr.agentId && st.agentUsage) delete st.agentUsage[tr.agentId];
  if (tr.agentId && st.agentDone) delete st.agentDone[tr.agentId];

  record(st, pend, {
    advice, usage, resolvedModel: tr.resolvedModel, durationMs: tr.totalDurationMs,
    toolUses: tr.totalToolUseCount, finalRequestTokens: tr.totalTokens,
  }, input.tool_use_id);
  settle(st, advice, false);
  saveState(sid, st);
  return false;
}

// Claude Code launches the advisor in the background. The session cannot go on
// until this hook ends, so waiting here gives the executor the answer in the same
// turn, as the original advisor does.
// After the limit the consultation goes on in the background. The hook timeout in
// hooks.json must be longer than the default limit.
async function waitForAnswer() {
  const id = input.tool_use_id;
  const deadline = Date.now() + opts.answerWaitMs;
  for (;;) {
    // Under the lock: a read during a write would look like an empty state.
    const st = withStateLock(sid, () => loadState(sid));
    if (!(st.pending || {})[id]) {
      const given = st.advice.find((a) => a.toolUseId === id);
      emit({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: given
            ? `The advisor has finished. Its guidance (the same text may arrive again as a hand-back, with nothing new in it):\n\n${given.text}`
            : 'The advisor finished without an answer, so this consultation does not count as a review.',
        },
      });
      return;
    }
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function onStop() {
  if (input.agent_id) return;
  if (!opts.enforce) return;
  const st = loadState(sid);
  if (!st.wroteSinceConsult) return;
  if (running(st)) return; // its answer will wake the session
  if ((st.failedConsults || 0) >= MAX_FAILED) return;
  if (st.finalBlockIssued || (st.finalBlocks || 0) >= 2) return; // do not insist
  st.finalBlockIssued = true;
  st.finalBlocks = (st.finalBlocks || 0) + 1;
  st.pendingMoment = 'final';
  saveState(sid, st);
  emit({
    decision: 'block',
    reason:
      `There were writes since the last advisor consultation, and the project rule asks for a final review before finishing. With the work already saved, the consultation is: the Agent tool with subagent_type "${AGENT}" and the prompt "moment: final". After its guidance, fix what it points out or finish.`,
  });
}
