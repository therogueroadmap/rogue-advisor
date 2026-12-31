# Changelog

## [Unreleased]

### Changed
- The README reports a first measurement of the advice, over 203 final consultations in real sessions, and what it does not prove.

## [0.2.2] - 2026-12-28

### Added
- Plugin icon (`.claude-plugin/icon.png`), declared in `plugin.json`.

### Changed
- The README counts the 0.2.1 fix as seen in a real `claude -p` session, no longer only in tests.

## [0.2.1] - 2026-12-28

### Fixed
- Consultations that Claude Code runs in the foreground, as it usually does in `claude -p`: the result only says that the report was delivered as a message, and the plugin took that notice for the advisor's answer. The log had no verdict, the next packets carried the notice instead of the earlier guidance, and a consultation with no report counted as a review. The report is now read from the advisor's transcript.

### Changed
- The README lists what has now been seen in real sessions: foreground consultations, trimmed packets and the pivot moment.

## [0.2.0] - 2026-12-22

### Fixed
- Consultations that Claude Code runs in the background: the verdict, tokens and duration are now recorded when the advisor stops, and the write gate opens only once its answer has arrived.
- A consultation that ends with no answer no longer counts as a review, in the background or in the foreground. After 2 in a row the plugin stops insisting, and the report counts those writes too. A text that the advisor wrote before a call is not taken for its answer.
- Hooks that run at the same time no longer overwrite each other's session state, nor make each other fail to save it on Windows.
- Consultations launched at the same time could get the same number, and then one overwrote the packet of the other.
- Packets that missed the executor's last words, because Claude Code had not written them to the transcript yet. The packet now ends right before the call to the advisor, and if that response was missing it is rebuilt when the advisor opens it.
- The advisor did not see its own earlier guidance. Packets now carry its last 5 answers in the session, apart from the user's requests.
- Messages that the user sends in the middle of a turn were missing from the packets.
- What background subagents report back to the executor was missing from the packets. Each report now appears once in every moment and mode, labelled as a subagent's. Condensed packets trim long ones, and the full material keeps them whole.
- `/advisor`, bare local commands such as `/clear`, their output and task notifications no longer count as user requests. Task notifications stay in the walkthrough.
- A call blocked by the write gate no longer counts as an error, a test run or a touched file.
- With `gate_scope` set to `prompt`, the report of a background task, the advisor's own included, closed the write gate again as if the user had written.
- The test suite did not start on Windows, and every run rewrote `test/sample-output/`. The samples are now regenerated only with `--write-samples`.
- Errors of calls made in parallel were listed under the last of those calls. Each one now goes under the call that failed.

### Changed
- `enforce` is off by default: the main model decides when to consult, as with the original advisor.
- `ADVISOR_DISABLE=1` also leaves the rules out.
- The session now waits for the advisor's answer, for up to 5 minutes, and the executor goes on with it in the same turn. `ADVISOR_WAIT_MS` changes the limit, and `0` turns the wait off. A value that is not a whole number leaves the default.

### Added
- `packet_complete` in the consultation log.
- Rules on how to treat the guidance: give it weight, adapt when evidence contradicts it, and consult again instead of switching silently.

## [0.1.0] - 2026-12-20

### Added
- `advisor` subagent: read-only reviewer on a configurable stronger model, answering with a verdict line and short guidance.
- Timing rules injected at session start, and `CLAUDE.advisor.md` to paste them into a project instead.
- Hooks: a gate on the first write of the session, a final review on stop, and a rewrite of the Agent call that discards the executor's text and sets the model.
- `scripts/condense.mjs`: builds a packet per moment (plan, stuck, pivot, final) from the transcript, with no model, and keeps the trimmed text in a separate full-material file.
- Consultation log and `scripts/report.mjs`, with the `report` skill, to compare condensed and full mode.
- Test suite with a constructed transcript and git repository.
