# Pi Config Rewrite — Implementation Plan

Target file: `.pi/plans/pi-config-rewrite-plan.md` (user-scope root: `machine_setup/dotfiles/pi/.pi/`)

## Goals

Clean-slate rewrite of the pi 1.8.0 agent setup: replace the ~2.5k-line child-process subagent extension with a lean in-process extension built directly on the pi SDK (`createAgentSession` + `subscribe` + persistent `SessionManager`); introduce a committed, OpenSpec-lite per-feature handoff-document convention (`docs/features/<feature>/{PLAN.md,TASKS.md}` + `docs/DECISIONS.md`) so context survives session and subagent boundaries; rework `AGENTS.md` and prompt templates around these two pillars; and delete stale/corrupted files per binding user decisions. Default model for parent and children is `qwen4-35B-A3B` (provider `llama-cpp-fedora`), overridable per agent via frontmatter.

## Decisions log (user, 2026-12-04)

Research context, audit findings, and sources: see `pi-config-rewrite-context.md` in this directory.

1. **Default model**: `qwen4-35B-A3B` for main session and all subagents. No agent gets a pinned `model:` frontmatter override yet — user wants to experiment first.
2. **Timeout enforcement v1**: `SUBAGENT_TIMEOUT_MIN` is **dropped for v1** — maxTurns-only has proven sufficient. (`session.abort()` exists per A2, so a wall-clock timeout remains a cheap future add-on.)
3. **Execution**: Phase 0+1 first; plan + context committed to the repo before implementation begins. Each phase remains a separate commit-able unit.

## Constraints

- **Plan-only output.** Nothing but this document is written now; the phased sequence below is executed later by a coder agent.
- **Binding user decisions** (do not re-litigate): qwen4-35B-A3B default everywhere with frontmatter `model:` as optional override; aggressive rewrite acceptable; keep herdr integration (`extensions/herdr-agent-state.ts`, herdr-managed file — **must not change**), keep `pi-permission-system` npm package, catppuccin themes, start-work skill; delete the exact paths listed in the cleanup phase.
- **Local llama.cpp backend serves one inference at a time** — parallel mode is not a feature, it is a footgun; the rewrite removes `tasks[]` from the schema outright rather than carrying the env-gated kill-switch dead code (rationale: clean slate approved; a schema-absent mode needs no runtime guard, no env var, and no dead replay path).
- **Rollback path**: everything lives in the dotfiles git repo; each phase is one commit-able unit so `git revert` restores the old extension.
- **SDK doc references** (verified by prior passes, build-on): `PKG=/home/joel/workspaces/dev-resources/machine_setup/dotfiles/pi/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent`; `PKG/docs/sdk.md` lines 8–143 cover `createAgentSession`, `SessionManager.inMemory()` vs persistent (lines 38–48), `subscribe()` + `agent_settled` (lines 77–94), model/thinking overrides (line 102, examples `examples/sdk/02-custom-model.ts`).
- **Unverified assumptions** (flagged, not silent — resolve at implementation step 1 before coding):
  - (A1) Exact option names on `createAgentSession` for model/thinking selection — read `PKG/examples/sdk/02-custom-model.ts` and `06-extensions.ts` first to confirm before coding.
  - (A2) RESOLVED: `session.abort()` exists (sdk.md "Prompting") — wall-clock timeout enforcement is feasible; no need to degrade to maxTurns-only.
  - (A3) RESOLVED: persistent session JSONL lives at `~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl` (session-format.md:11) — handoff docs and the delegation log link this path.
  - (A4) RESOLVED (reviewer-verified): `DefaultResourceLoader` auto-discovers `~/.pi/agent/extensions/` (06-extensions.ts header comment), so `pi-permission-system` loads into SDK-created child sessions by default — child permission gating works with no extra wiring. Do NOT also load it via `extensionFactories`/`additionalExtensionPaths` (double-registration risk). Note: `extensionFactories` takes inline factory functions, not package paths; the explicit-path mechanism is `additionalExtensionPaths`. Verify at implementation step 1 with one e2e permission prompt from a child; if the child write is ungated, STOP and escalate — trust boundary.

## Section 1 — New subagent extension design

### Recommendation: in-process SDK sessions (NOT child processes)

Rationale per dimension:

| Dimension | In-process SDK | Child processes (current) |
|---|---|---|
| Permission system | Works: `DefaultResourceLoader` auto-discovers `~/.pi/agent/extensions/` so pi-permission-system loads into children (A4 resolved; e2e-verify in Phase 0) | Works via file inbox |
| Streaming transparency | `session.subscribe()` gives typed events in-process — deletes `stream.ts` (JSONL parser) and `ui-relay.ts` (RPC dialog relay) entirely | Needs `--mode json`/`rpc` stdout parsing + stdin pipes + watchdogs |
| Replayability | `SessionManager` persists child JSONL natively; no `--no-session` fighting; path discoverable and linkable from handoff docs | Requires deliberate session-dir plumbing |
| Code size | ~450–550 lines total | ~2.5k lines |
| Cost attribution | Native via combined `usage` on the tool result (extensions.md:2302 — the documented path for tools making nested LLM calls) | Manual |
| Crash/resource isolation | Weaker — a child panic must be try/caught | Stronger |
| Timeout enforcement | maxTurns via event counting (v1); wall-clock via `session.abort()` deferred — A2 resolved, cheap to add later | SIGTERM→SIGKILL, robust |

On a single local inference backend, process isolation buys nothing (no GPU contention to arbitrate), while every transparency/replayability feature gets *cheaper* in-process. The only real regression is hard kill-on-timeout; per the decisions log, v1 relies on maxTurns alone (user-validated as sufficient), and a hung child hangs only the parent tool call, which the model sees as an error and can re-dispatch.

### Tool schema (registered in `extensions/subagent/index.ts`)

```ts
pi.registerTool({
  name: "subagent",
  label: "Delegate to subagent",
  description: <capability-led text; dynamic "Available agents:" line built from live
    discovery, same pattern as current index.ts line 77-78 minus parallel>,
  parameters: Type.Object({      // FLAT all-optional schema — see field finding below
    agent: Type.Optional(Type.String()), task: Type.Optional(Type.String()),
    chain: Type.Optional(Type.Array(ChainStep)), maxTurns: Type.Optional(Type.Number()),
    feature: Type.Optional(Type.String()),
  })
})
```

(chain steps carry the `{previous}` placeholder, substituted by the orchestrator.)

**Field finding (2026-12-04, post-implementation):** the originally planned `Type.Union` schema
broke argument passing in production — every call arrived at `execute()` with `{}` and pi-schema
reported `agent: missing / task: missing`. Reverted to the old extension's proven flat
all-optional `Type.Object` shape with shape validation (`{agent,task}` XOR `{chain:[...]}`) in
`execute()`, which returns isError for invalid combinations — consistent with the docs' guidance
to check constraints the schema can't express (extensions.md:172-186). Do not reintroduce unions
tool schemas without an e2e test first.

**Field finding 2 (2026-12-05):** returning a hand-summed `usage` object on a tool result crashed
the TUI footer (`usage.cost.total` read unguarded in usage-totals). Rule: a tool-result `usage`
must be a COMPLETE pi-ai `Usage` (numeric token fields + nested `cost` object) or omitted entirely;
`sumUsage` now validates the full shape on every source and returns undefined otherwise.

- `{previous}` substitution: same regex as current `index.ts` line 248 (`step.task.replace(/\{previous\}/g, previousOutput)`), where `previousOutput` = final assistant text of step N-1.
- Depth gate: keep. Read `PI_SUBAGENT_DEPTH` (default 0); register the tool only when `depth < PI_SUBAGENT_MAX_DEPTH` (default 1). Children get `PI_SUBAGENT_DEPTH = depth+1` via env for the duration of the child call, restored after (in-process: set/restore around the call in a `try/finally`). **The tool MUST be registered with `executionMode: "sequential"`** (extensions.md:979, :2209, :2322): sibling tool calls from one assistant message execute concurrently by default, which would race the process-global env var and let a grandchild see depth 0 — unbounded recursion against a one-inference backend. Belt-and-braces: also hold an in-module mutex around the set/restore window.
- **No `tasks[]`, no `SUBAGENT_PARALLEL`.** Deleted, not gated.

### Model resolution order

1. Agent frontmatter `model:` (e.g. if a future agent pins a stronger reviewer model),
2. `SUBAGENT_MODEL` env override (new; single var replaces the per-spawn arg logic at `spawn.ts` line 137),
3. settings default (`qwen4-35B-A3B` / `llama-cpp-fedora`, already in `settings.json` — no settings change needed).

Unresolvable model rule (frontmatter or `SUBAGENT_MODEL` names a model the runtime can't resolve — `getModel` returns `undefined`): fail the delegation fast with an error naming the bad source (frontmatter vs env vs settings). No silent fallback to the default — a typo'd override must be loud, not swallowed.

### Progress transparency

`session.subscribe()` in the parent forwards into the tool's `onUpdate` callback (the SDK tool contract already supports streaming updates — the current extension's `chainUpdate` pattern at `index.ts` lines 251–274 is the behavioral reference):

- `tool_execution_start/end` → live turn/tool counters + breadcrumb `→ agent (task): turn N` (compact line, same UX as roadmap row 6).
- `message_update` text deltas → optional last-line preview.
- Two child-only tools registered via a small child-side extension factory (loaded only into child sessions):
  - `surface_question(agent, question)` → the child extension appends a custom entry (`appendEntry("subagent_question", ...)`); the parent's `subscribe` detects the entry and calls `session.abort()` on the child session (sdk.md "Prompting"), then returns the UNRESOLVED QUESTION banner. (This is THE mechanism — there is no documented extension-side stop API; do not rely on an invented primary path.)
  - `report_progress(step, detail)` → non-halting, recorded into a ring buffer (cap 10) in the tool result details. Drill-in UI is deferred to a later iteration; v1 only surfaces the latest entry in the compact running line.
- Parent surfaces: compact running line during execution; on completion, result text + `Session: <jsonl-path>` line.

### Result / handoff contract

- Each child returns its final assistant text (truncated/stored per the retained message cap — see policy vars). Cost attribution: return combined child `usage` on the tool result (extensions.md:2302), the documented path for nested LLM calls.
- Child session JSONL persists (persistent `SessionManager`, assumption A3); the delegation log line records `sessionFile` so any delegation is replayable/resumable.
- Optional `feature: "docs/features/<feature>"` param on single/chain steps: when present, the parent appends a fenced result block (`### <agent> — <ISO date>` + final text, first ~40 lines) to that feature's `TASKS.md` under `## Session log`. This is the machine-written half of the handoff convention; the human/agent-written half is the doc files themselves (Section 2).
- Chain mode stops cleanly on `surface_question` (not an error): log status `"question"`, return banner + re-dispatch guidance — behavior preserved from `index.ts` lines 292–307.

### Delegation log

Same file, same line format (AGENTS.md documents it; `jq`-compatibility is a stated user habit):
`~/.local/state/pi-agent/delegations.log`, one JSON line `{ts, mode, agents, taskHash, status, durationMs}` **plus new field** `sessionFile` (append-only field addition — old readers via `jq -r .status` unaffected).

### Policy vars — keep vs drop

| Var | Disposition | Rationale |
|---|---|---|
| `PI_SUBAGENT_MAX_DEPTH` | **Keep** (default 1) | Nested-spawn protection still meaningful |
| `PI_SUBAGENT_DEPTH` | **Keep** (internal) | Depth tracking mechanism |
| `PI_SUBAGENT_STORED_MSGS` | **Keep** (default 60, floor 10, first 3 + last N−3) | Bounds parent-session JSONL growth; proven chokepoint design (roadmap row 13) |
| `SUBAGENT_MAX_TURNS` | **Keep** (env ceiling on `maxTurns` param) | Only runaway guard on a local backend |
| `SUBAGENT_MODEL` | **New** | Model override tier |
| `SUBAGENT_TIMEOUT_MIN` | **Drop in v1** (user decision: maxTurns-only is sufficient); A2 resolved (`session.abort()` exists) makes it a cheap future add-on | Runaway guard remains `SUBAGENT_MAX_TURNS` |
| `SUBAGENT_NUDGE`, `SUBAGENT_NUDGE_TURNS` | **Drop** | Nudge machinery was opt-in, unproven; re-add only on evidence |
| `SUBAGENT_RPC`, `PI_SUBAGENT_UI_RELAY` | **Drop** | RPC exists solely for child-process dialog relay; in-process `subscribe` replaces it |
| `SUBAGENT_PARALLEL` | **Drop** | Schema-absent parallel needs no switch |

### File layout (migration)

New `extensions/subagent/` — 5 small files replacing 12:
- `index.ts` (~250 lines): tool registration, depth gate, single/chain orchestration, subscribe→onUpdate, feature-doc append, halt protocol.
- `agents.ts` (~80 lines): frontmatter discovery/parse of `agent/agents/*.md` (name, description, tools, optional model) — replace current `agents.ts`.
- `config.ts` (~40 lines): the five kept vars above.
- `log.ts` (~30 lines): JSONL append (from current `delegation-log.ts`).
- `child-tools.ts` (~60 lines): extension factory registering `surface_question`/`report_progress` in child sessions.
- `README.md`: rewritten file-layout + policy-var doc.

## Section 2 — Handoff document convention (OpenSpec-lite)

Committed, per-repo, per-feature. Lives in each target repo, not in dotfiles.

```
docs/
  DECISIONS.md                      # repo-level; append-only log
  features/
    <feature-slug>/
      PLAN.md                       # why / what / acceptance criteria
      TASKS.md                      # checkboxes + embedded verify commands + session log
    archive/
      YYYY-MM-DD-<feature-slug>/    # moved wholesale on completion
```

Rationale for this shape over heavier OpenSpec: two rigid template-shaped files per feature + one decisions log is the minimum that lets a weak local model resume cold — the resume protocol is literally "read PLAN.md, then TASKS.md, continue at first unchecked box, run its verify command." No change-proposal/spec delta layers (OpenSpec's heavier half). Small grep-friendly files beat indexes: no generated index file at all; `ls docs/features/` is the index.

**`PLAN.md` skeleton** (agent fills verbatim; headings are load-bearing for weak-model parsing):
```md
# <Feature name>
## Why            <!-- 2-4 sentences, the problem in user terms -->
## What           <!-- bullet list of user-visible outcomes; NOT implementation steps -->
## Out of scope   <!-- explicit non-goals -->
## Acceptance criteria  <!-- numbered; each one testable by a command or a manual check -->
```

**`TASKS.md` skeleton:**
```md
# Tasks — <Feature name>
Resume rule: work top-down; a task is DONE only when its verify command passes.

- [ ] 1. <task, one sentence, one file-area>
      Verify: `<exact command>`
- [ ] 2. ...
      Verify: `<command>`

## Session log   <!-- appended by subagent tool's `feature` param and by agents at session end -->
```

Archive rule (append to the resume rule): a feature folder moves to `archive/` ONLY when every acceptance criterion in PLAN.md maps to a checked, verified task — never with unchecked boxes.

**`DECISIONS.md` skeleton:**
```md
# Decisions
- D-<n> <date> — <decision>. Rejected: <alternative + one-line why>. Deferred: <id'd open items or "none">.
```

**Where the convention is wired in:**
- `AGENTS.md` gets a "Handoff docs" section (Section 3): session-start = "if the task names or implies a feature folder, read `docs/features/<slug>/PLAN.md` + `TASKS.md` before anything else; never trust a self-written summary over the files"; session-end = "check off completed tasks, append decisions, move the folder to `archive/` when all acceptance criteria pass."
- The new extension's optional `feature` param writes machine results into `TASKS.md` §Session log (Section 1 contract) — so subagent outcomes are recoverable even if the orchestrator's own summary is lost.
- `designer.md` agent prompt: plans for multi-session work must name the feature slug and produce PLAN.md/TASKS.md content in its report.

## Section 3 — AGENTS.md rework + prompt templates

`~/.pi/agent/AGENTS.md` (mirror at `machine_setup/dotfiles/pi/.pi/agent/AGENTS.md`):

- **Keep as-is**: routing table, inline-vs-delegate thresholds, verification protocol, failure/ambiguity protocol, guardrails. These are behaviorally validated and independent of the extension internals.
- **Rewrite "Mode selection"**: delete the parallel kill-switch paragraph (parallel no longer exists); keep chain-as-one-unit + `{previous}` + strictly-sequential-branches rules; update the tool-schema examples to the new flat single/chain shape (see Field finding — NOT a Type.Union).
- **Rewrite "Context economy" delegations-log bullet**: same file/format, add the `sessionFile` field ("replay any delegation by resuming its session file — do not re-run blindly").
- **Add "Handoff docs" section**: the session-start/session-end contract from Section 2 (≤15 lines), pointing at the feature-folder convention and the `feature` tool param.
- **Update "Delegation brief standard" example**: the example references the old kill-switch test (`SUBAGENT_PARALLEL` unset); replace with an example matching the new schema.
- Net effect: roughly −20/+30 lines; no section removed except dead parallel text. (Schema-related edits ship with Phase 1 — see step 14.)

**Prompt templates (`agent/prompts/`)**:
- `implement-and-review.md`, `research-then-plan.md`, `plan-review.md`, `ops-change.md`: keep unchanged — they compose agents, not extension internals.
- `plan-only.md`: keep, but add one line: "If the plan spans sessions, emit PLAN.md/TASKS.md content per the handoff-doc convention."
- No template becomes fully redundant; nothing new needed.

**Agent frontmatter (`agent/agents/*.md`)**: keep all six agents and their `tools:` allowlists verbatim (roadmap row 12's lesson: extension tools `surface_question`/`report_progress` must stay in the allowlists of reviewer/designer/coder/worker/integrator/researcher — but they're now registered by the child-side factory; **if SDK child sessions register them as extension tools, the `--tools`-strips-extension-tools hazard may not apply; verify at implementation step, and keep the allowlist entries either way as harmless**). Add optional `model:` frontmatter support documentation in `agents/README.md`; set no `model:` on any agent by default (settings default governs).

## Section 4 — Cleanup list + settings.json

Exact deletions (binding decisions; all inside the dotfiles git tree):

1. `dotfiles/agents/.agents/skills/subdelegate/` — empty husk skill.
2. `dotfiles/pi/.pi/agent/extensions/subagent-docs/planned-agents-and-workflows.md` — corrupted; delete the now-empty `subagent-docs/` directory too.
3. `dotfiles/pi/.pi/agent/extensions/subagent/PLAN-permission-forwarding.md` — completed.
4. `dotfiles/pi/.pi/agent/missions/index/` — stale (verify empty/no inbound references first: `grep -r "missions/" agent/` excluding install/).
5. `dotfiles/pi/.pi/agent/intercom/extension-state/` — stale (same reference check).
6. Superseded plans — move, don't delete (they're history): `.pi/plans/subagent-roadmap.md`, `.pi/plans/file-based-skill-orchestrator.md`, `.pi/plans/file-based-skill-orchestrator/`, `.pi/plans/existing-subagent-example.md` → `.pi/plans/archive/`. The new plan file explicitly supersedes all four. (Alternative considered: delete outright — rejected because roadmap.md contains the only verified RPC/event-channel findings and costs nothing to archive.)
7. Old extension files replaced wholesale by the rewrite: `extensions/subagent/{spawn,ui-relay,results,stream,schema,display,types}.ts` deleted; `{index,agents,config,delegation-log}.ts` rewritten; `delegation-log.ts` renamed to `log.ts`. Rollback = `git revert` the commit(s), so deletion is safe.

**settings.json**: no changes. `defaultProvider: "llama-cpp-fedora"` + `defaultModel: "qwen4-35B-A3B"` already encode the binding default; `pi-permission-system`, hypa, themes, and packages stay.

## File Changes (summary blocks)

- `.pi/agent/extensions/subagent/index.ts` (rewrite, ~250 lines) — tool registration + orchestration. *Why:* single chokepoint for schema, depth gate, mode logic; mirrors the current file's proven control flow (`index.ts` lines 125–315) minus spawn/stream/RPC layers.
- `.pi/agent/extensions/subagent/agents.ts` (rewrite, ~80 lines) — frontmatter loader. *Why:* discovery pattern is validated (dynamic "Available agents:" line); only the process-spawn coupling goes away.
- `.pi/agent/extensions/subagent/config.ts` (rewrite, ~40 lines) — five kept vars + `SUBAGENT_MODEL`. *Why:* the dropped vars exist only for child-process mechanics.
- `.pi/agent/extensions/subagent/log.ts` (new from `delegation-log.ts`) — JSONL append incl. `sessionFile`. *Why:* format stability preserves the user's jq workflows.
- `.pi/agent/extensions/subagent/child-tools.ts` (new, ~60 lines) — child-side `surface_question`/`report_progress` factory. *Why:* keeps parent index.ts small; mirrors roadmap rows 11–12 protocol.
- `.pi/agent/extensions/subagent/README.md` (rewrite) — layout + vars. *Why:* current README documents deleted files.
- `dotfiles/pi/.pi/agent/AGENTS.md` (+ `~/.pi/agent/AGENTS.md` mirror) — Section 3 edits. *Why:* prompt must match the new tool schema or the model will call a nonexistent `tasks[]` mode.
- `dotfiles/pi/.pi/agent/prompts/plan-only.md` — one-line handoff-doc addition. *Why:* plans born here should seed feature folders.
- `dotfiles/pi/.pi/agent/agents/designer.md` — append handoff-doc duty (emit PLAN.md/TASKS.md content). *Why:* designer is the plan producer; convention must be instructed where plans are made.
- `dotfiles/pi/.pi/agent/agents/README.md` — document optional `model:` frontmatter. *Why:* override mechanism is now first-class.
- `.pi/plans/pi-config-rewrite-plan.md` — this document (created first per process rule; archived superseded plans per Section 4).

## Step-by-step Modification Sequence

Phase 0 — ground + scaffold (prerequisite for everything)

1. Read `PKG/examples/sdk/02-custom-model.ts` and `PKG/examples/sdk/06-extensions.ts` in full → confirm A1 (exact `createAgentSession` option names) and A4-in-practice (user extensions auto-load into SDK children; e2e-test one permission prompt from a child). A2/A3 are already resolved from docs. Record confirmations at the top of `pi-config-rewrite-plan.md` under "Resolved assumptions". *Rationale: every later step references these names; guessing them is how the 2.5k-line version accreted.* If a child write is NOT gated by pi-permission-system in the e2e test: STOP and escalate — trust boundary.
2. Save this plan to `.pi/plans/pi-config-rewrite-plan.md`; create `.pi/plans/archive/` and `git mv` the four superseded plans into it (Section 4 item 6). Prerequisite for nothing, but done early so the repo state is honest.

Phase 1 — new extension (one commit-able unit)

3. Write `extensions/subagent/config.ts` → five kept vars + `SUBAGENT_MODEL`, parsing patterns copied from current `config.ts` lines 9–44 (floor/default guards). Prerequisite for steps 4–7 (they import it).
4. Write `extensions/subagent/agents.ts` → frontmatter discovery/parse (name, description, tools, optional `model`) from `agent/agents/*.md`; same live-discovery API surface the current `agents.ts` exports. Prerequisite for the tool description's dynamic agent list.
5. Write `extensions/subagent/log.ts` → `logDelegation(mode, agents, taskText, status, durationMs, sessionFile?)` appending to `~/.local/state/pi-agent/delegations.log`. Keep the taskHash join rule from current `index.ts` lines 133–137.
6. Write `extensions/subagent/child-tools.ts` → extension factory registering `surface_question` (appendEntry custom entry → parent `subscribe` detects it → parent calls `session.abort()` on the child — THE mechanism per §1) and `report_progress` (non-halting, ring-buffer feed; latest entry surfaced in the compact running line).
7. Write `extensions/subagent/index.ts` → depth gate (skip registration when `PI_SUBAGENT_DEPTH >= PI_SUBAGENT_MAX_DEPTH`); register with `executionMode: "sequential"` + in-module mutex around the depth-env set/restore window; TypeBox flat all-optional schema, single/chain shapes validated in `execute()` (no `tasks[]`; the planned `Type.Union` failed in production — see Field finding under Section 1); model resolution frontmatter→`SUBAGENT_MODEL`→settings with fail-fast on unresolvable; child `cwd` = parent cwd (drives resource discovery, context files, session grouping — state explicitly); in-process child loop: try/catch around `createAgentSession` + `prompt()`, `session.dispose()` in `finally` (sdk.md example pattern), `logDelegation(..., "error")` on exception → resolved model + child-tools factory + auto-loaded user extensions per A4 → `subscribe()` bridge to `onUpdate` (counters, breadcrumbs, progress) → chain `{previous}` substitution (regex from current line 248) → combined `usage` on the tool result (extensions.md:2302) → stored-message cap in the result-details chokepoint (roadmap row 13 design) → question halt via custom-entry + parent `session.abort()` (behavior of current lines 292–307) → optional `feature` param appends result block to `docs/features/<slug>/TASKS.md` §Session log → `logDelegation` with `sessionFile`.
8. Delete `spawn.ts`, `ui-relay.ts`, `results.ts`, `stream.ts`, `schema.ts`, `display.ts`, `types.ts`, `PLAN-permission-forwarding.md`; rewrite `README.md`. *Why: deletion only after the new index.ts exists keeps the tree loadable at every commit.*
8b. Apply the schema-related AGENTS.md edits (step 14's first commit) in the SAME commit-able unit as Phase 1 — do not leave stale `tasks[]`/`SUBAGENT_PARALLEL` docs live after the schema changes.

Phase 1 verification:

9. Load check: fresh `pi` session starts with zero extension errors; `subagent` tool listed with correct schema (no `tasks[]` property when inspected).
10. E2E single: delegate a trivial read-only task to `researcher`-equivalent or `worker` ("read README.md of this repo, report its first line") → expect compact progress line, result text, `Session:` path, and one `ok` line in `delegations.log` with `sessionFile`; resume the child session file manually to confirm replayability.
11. E2E chain: two-step chain with `{previous}` (e.g. designer plan → reviewer plan-review) → expect previous output present in step 2's task, both results stored, one `chain` log line.
12. E2E halt: task that triggers `surface_question` → chain stops with banner, log status `question`, no error cascade.
13. Model override check: set `SUBAGENT_MODEL` to a valid alternate; confirm child session file records it (and frontmatter override when temporarily added to one agent md).

Phase 2 — prompts + convention (one commit-able unit)

14. Edit `agent/AGENTS.md` + `~/.pi/agent/AGENTS.md` mirror per Section 3. **Split into two commits**: the schema-related edits (remove `tasks[]`/`SUBAGENT_PARALLEL` references, new flat single/chain shape) land WITH Phase 1 — otherwise any session between commits reads stale schema docs and calls a dead mode; the remaining edits (Mode selection rewrite, Context-economy log bullet, Delegation-brief example, Handoff docs section) stay in Phase 2. Routing/verification/guardrails untouched. *Why: AGENTS.md is injected verbatim; stale schema references would mislead the model.*
15. Edit `prompts/plan-only.md` (one line) and `agents/designer.md` (handoff-doc duty); update `agents/README.md` with `model:` frontmatter doc.
16. Create the convention templates as committed examples inside the dotfiles-managed skills dir OR a short `docs/convention.md` snippet embedded in AGENTS.md's Handoff section — decision: embed the two skeletons directly in AGENTS.md (≤20 lines total) rather than adding a file; *rationale: weak models read the injected prompt, not extra files; skeletons are short enough to inline.*

Phase 2 verification: 17. Fresh session asks designer to plan a toy 2-task feature → report must contain PLAN.md/TASKS.md content with verify commands; orchestrator creates `docs/features/toy/` in a scratch repo and runs the chain against it → TASKS.md §Session log receives subagent result blocks; check one box + move-to-archive flow manually.

Phase 3 — cleanup (final commit-able unit)

18. Execute Section 4 deletions 1–5 after `grep -r` reference checks for `missions/`, `intercom/`, `subdelegate` across `agent/` (exclude `install/`); confirm no extension or prompt references them.
19. Final regression: fresh session, one single delegation + one inline edit; confirm delegation log writes, herdr state reporting still fires (`HERDR_ENV=1` env path untouched — `herdr-agent-state.ts` was never modified), permission system prompts still gate a write tool in a child.

Rollback: each phase is independently revertable (`git revert`); Phase 1 rollback = restore deleted files from git and revert new ones. No phase touches `settings.json`, `install/`, `themes/`, or `herdr-agent-state.ts`.