# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-20

### Added
- `advisor` subagent: read-only reviewer on a configurable stronger model, answering with a verdict line and short guidance.
- Timing rules injected at session start, and `CLAUDE.advisor.md` to paste them into a project instead.
- Hooks: a gate on the first write of the session, a final review on stop, and a rewrite of the Agent call that discards the executor's text and sets the model.
- `scripts/condense.mjs`: builds a packet per moment (plan, stuck, pivot, final) from the transcript, with no model, and keeps the trimmed text in a separate full-material file.
- Consultation log and `scripts/report.mjs`, with the `report` skill, to compare condensed and full mode.
- Test suite with a constructed transcript and git repository.
