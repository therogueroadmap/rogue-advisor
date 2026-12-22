# Changelog

## [Unreleased]

### Fixed
- Consultations that Claude Code runs in the background: the verdict, tokens and duration are now recorded when the advisor stops, and the write gate opens only once its answer has arrived.
- A consultation that ends with no answer no longer counts as a review. After 2 in a row the plugin stops insisting.
- Hooks that run at the same time no longer overwrite each other's session state.

## [0.1.0] - 2026-12-20

### Added
- `advisor` subagent: read-only reviewer on a configurable stronger model, answering with a verdict line and short guidance.
- Timing rules injected at session start, and `CLAUDE.advisor.md` to paste them into a project instead.
- Hooks: a gate on the first write of the session, a final review on stop, and a rewrite of the Agent call that discards the executor's text and sets the model.
- `scripts/condense.mjs`: builds a packet per moment (plan, stuck, pivot, final) from the transcript, with no model, and keeps the trimmed text in a separate full-material file.
- Consultation log and `scripts/report.mjs`, with the `report` skill, to compare condensed and full mode.
- Test suite with a constructed transcript and git repository.
