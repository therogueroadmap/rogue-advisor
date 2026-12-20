// Entry point for every rogue-advisor hook.
// Usage: node hook.mjs <event>   (the hook's JSON input arrives on stdin)
import fs from 'node:fs';
import path from 'node:path';
import {
  readStdinJson, options, loadState, saveState, freshState, appendLog, emit, dataDir,
  isAdvisorType, toolChangesState, parseMoment,
} from './lib.mjs';
import { parseTranscript, buildPacket, estimateTokens, fullRenderChars } from './condense.mjs';

const AGENT = 'rogue-advisor:advisor';

// Accepts the English verdicts and their Spanish equivalents.
const VERDICTS = { CONTINUE: 'CONTINUE', ADJUST: 'ADJUST', CHANGE: 'CHANGE', SEGUIR: 'CONTINUE', AJUSTAR: 'ADJUST', CAMBIAR: 'CHANGE' };

const RULES = `The rogue-advisor plugin is active in this session. The ${AGENT} subagent is a read-only reviewer that runs on a stronger model and sees the session as a packet condensed by a script.

This project's rule for when to consult the advisor (adapted from Anthropic's guidance for its advisor tool):
- Before substantive work: before writing, before committing to an interpretation and before building on an assumption. Orienting first (finding files, reading, seeing what is there) is not substantive work; writing, editing and declaring an answer are.
- When the task looks complete. Before that consultation the deliverable is saved: file written, result saved or change committed.
- When stuck: errors recurring, an approach that does not converge, or results that do not fit.
- When considering a change of approach.
- On tasks longer than a few steps, at least one consultation before committing to an approach and one before declaring done. On short reactive tasks, where the next action is dictated by the output just read, more consultations are not needed.

How to consult: the Agent tool with subagent_type "${AGENT}" and a prompt that contains only the moment, one of "moment: plan", "moment: stuck", "moment: pivot" or "moment: final". A hook builds the context and replaces the rest of the prompt, so no questions are added. The answer starts with VERDICT: CONTINUE, ADJUST or CHANGE, followed by short guidance.

A hook blocks the first write (Edit, Write or a state-changing command) until there has been a consultation, and stopping a task that made writes asks for a final consultation.`;

const event = process.argv[2];
const input = await readStdinJson();
const opts = options();
const sid = input.session_id || 'no-session';

try {
  switch (event) {
    case 'session-start': onSessionStart(); break;
    case 'prompt': onPrompt(); break;
    case 'gate': onGate(); break;
    case 'post-write': onPostWrite(); break;
    case 'pre-agent': await onPreAgent(); break;
    case 'post-agent': onPostAgent(); break;
    case 'subagent-stop': onSubagentStop(); break;
    case 'stop': onStop(); break;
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
    emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: RULES } });
  }
}

function onPrompt() {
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
  if ((st.gateBlocks || 0) >= 3) {
    // Escape hatch: after 3 blocks without a consultation, do not lock the session.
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
        `This is the first write and the advisor has not been consulted yet. The project rule asks for a consultation first: the Agent tool with subagent_type "${AGENT}" and the prompt "moment: plan". After reading its guidance, this write can be repeated.`,
    },
  });
}

function onPostWrite() {
  if (input.agent_id) return;
  if (!toolChangesState(input.tool_name, input.tool_input)) return;
  const st = loadState(sid);
  st.wroteEver = true;
  st.wroteSinceConsult = true;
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

async function onPreAgent() {
  const ti = input.tool_input || {};
  if (!isAdvisorType(ti.subagent_type)) return;
  const st = loadState(sid);

  // The transcript is written asynchronously: a short pause helps the current
  // turn reach the disk.
  await new Promise((r) => setTimeout(r, 400));
  const { events, bytes } = parseTranscript(input.transcript_path);
  const moment = parseMoment(ti.prompt) || autoMoment(st, events);
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || null;
  const res = buildPacket({ events, moment, mode: opts.mode, cwd });

  const n = (st.consults || 0) + Object.keys(st.pending || {}).length + 1;
  const id = `${String(sid).slice(0, 8)}-${n}-${Date.now().toString(36)}`;
  const dir = packetDir();
  const packetFile = path.join(dir, `consultation-${n}-${moment}-packet.md`);
  const fullFile = path.join(dir, `consultation-${n}-${moment}-full.md`);
  fs.writeFileSync(packetFile, res.packet);
  fs.writeFileSync(fullFile, res.full);

  const fullChars = opts.mode === 'full' ? res.packet.length : fullRenderChars(events);
  appendLog({
    type: 'consultation', id, ts: new Date().toISOString(), session: sid, cwd, moment,
    moment_source: parseMoment(ti.prompt) ? 'executor' : (st.pendingMoment ? 'hook' : 'automatic'),
    mode: opts.mode, model_requested: opts.model,
    packet_chars: res.packet.length, packet_tokens_est: estimateTokens(res.packet.length),
    session_full_chars: fullChars, session_full_tokens_est: estimateTokens(fullChars),
    transcript_bytes: bytes, trimmed_sections: res.trimmed, packet_file: packetFile,
  });

  st.pending = st.pending || {};
  st.pending[input.tool_use_id || id] = { id, moment, dir, n };
  saveState(sid, st);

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

function onSubagentStop() {
  if (!isAdvisorType(input.agent_type)) return;
  const usage = input.agent_transcript_path ? sumUsage(input.agent_transcript_path) : null;
  if (!usage) return;
  const st = loadState(sid);
  st.agentUsage = st.agentUsage || {};
  st.agentUsage[input.agent_id] = usage;
  saveState(sid, st);
}

function onPostAgent() {
  const ti = input.tool_input || {};
  if (!isAdvisorType(ti.subagent_type)) return;
  const st = loadState(sid);
  const tr = input.tool_response || {};
  const pend = (st.pending || {})[input.tool_use_id] || null;
  if (pend) delete st.pending[input.tool_use_id];

  const advice = Array.isArray(tr.content)
    ? tr.content.map((b) => (b && b.text) || '').join('\n')
    : (typeof tr === 'string' ? tr : '');
  const vm = advice.match(/(?:VERDICT|VEREDICTO):\s*(CONTINUE|ADJUST|CHANGE|SEGUIR|AJUSTAR|CAMBIAR)/i);
  const verdict = vm ? VERDICTS[vm[1].toUpperCase()] : null;

  let usage = tr.agentId && st.agentUsage ? st.agentUsage[tr.agentId] : null;
  if (!usage && tr.agentId && input.transcript_path) {
    usage = sumUsage(input.transcript_path.replace(/\.jsonl$/, '') + `/subagents/agent-${tr.agentId}.jsonl`);
  }
  if (tr.agentId && st.agentUsage) delete st.agentUsage[tr.agentId];

  let adviceFile = null;
  if (pend && advice) {
    adviceFile = path.join(pend.dir, `consultation-${pend.n}-${pend.moment}-answer.md`);
    try { fs.writeFileSync(adviceFile, advice); } catch { adviceFile = null; }
  }

  appendLog({
    type: 'result', id: pend ? pend.id : null, ts: new Date().toISOString(), session: sid,
    moment: pend ? pend.moment : null, verdict,
    changed_course_suggested: verdict ? verdict !== 'CONTINUE' : null,
    resolved_model: tr.resolvedModel || null, duration_ms: tr.totalDurationMs || null,
    tool_uses: tr.totalToolUseCount ?? null, final_request_tokens: tr.totalTokens ?? null,
    run_usage: usage, advice_chars: advice.length, advice_file: adviceFile,
  });

  st.consults = (st.consults || 0) + 1;
  st.consultedSincePrompt = true;
  st.lastConsultAt = new Date().toISOString();
  st.wroteSinceConsult = false;
  st.pendingMoment = null;
  st.gateBlocks = 0;
  saveState(sid, st);
}

function onStop() {
  if (input.agent_id) return;
  if (!opts.enforce) return;
  const st = loadState(sid);
  if (!st.wroteSinceConsult) return;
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
