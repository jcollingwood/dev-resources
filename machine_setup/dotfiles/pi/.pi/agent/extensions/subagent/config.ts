/**
 * Env/policy constants, parsed once at module load.
 */

// Nesting-depth policy: a session at depth d may register the subagent tool iff d < SUBAGENT_MAX_DEPTH.
// Default 1 (top level only); floor 1 so the top level can always spawn. Opt in via PI_SUBAGENT_MAX_DEPTH=2 for one nesting level.
const _subagentMaxDepthParsed = parseInt(process.env.PI_SUBAGENT_MAX_DEPTH ?? "", 10);
export const SUBAGENT_MAX_DEPTH = Math.max(1, Number.isFinite(_subagentMaxDepthParsed) ? _subagentMaxDepthParsed : 1);
// Current nesting depth of this session (internal: the parent sets PI_SUBAGENT_DEPTH around the
// in-process child run, then restores it). Default 0; children never see depth 0.
const _subagentDepthParsed = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "", 10);
export const SUBAGENT_DEPTH = Math.max(0, Number.isFinite(_subagentDepthParsed) ? Math.floor(_subagentDepthParsed) : 0);
// Stored-message cap per child result: bounds how much transcript is embedded in
// persisted details (session JSONL bloat guard). Keep first 3 + last (CAP-3).
export const SUBAGENT_STORED_MSG_CAP = (() => {
	const raw = parseInt(process.env.PI_SUBAGENT_STORED_MSGS ?? "", 10);
	return Number.isFinite(raw) && raw > 0 ? Math.max(raw, 10) : 60;
})();
// Org-level hard ceiling on assistant turns per child; overridable via env (SUBAGENT_MAX_TURNS),
// floor of 0 (= unlimited). A caller's maxTurns param can only tighten this, never loosen it.
const _subagentMaxTurnsParsed = parseInt(process.env.SUBAGENT_MAX_TURNS ?? "", 10);
export const SUBAGENT_MAX_TURNS = Math.max(0, Number.isFinite(_subagentMaxTurnsParsed) ? Math.floor(_subagentMaxTurnsParsed) : 0);
// Optional model override for child sessions. Resolution order: agent frontmatter `model:` >
// SUBAGENT_MODEL env > settings default. Unresolvable values must fail fast (no silent fallback).
export const SUBAGENT_MODEL = process.env.SUBAGENT_MODEL?.trim() || undefined;