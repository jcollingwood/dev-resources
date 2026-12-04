# Pi Config Rewrite — Research & Decision Context

Companion to `pi-config-rewrite-plan.md`. Records the audit, research, and user decisions that
produced the plan, so the rationale survives without re-deriving it. Date: 2026-12-04.

## 1. Audit findings (worker pass, read-only)

Config layout: live config at `dotfiles/pi/.pi` (symlinked as `~/.pi`); skills at
`dotfiles/agents/.agents` (symlinked as `~/.agents`). Dotfiles git repo = rollback mechanism.

- **Subagent model selection** was the known pain point: `extensions/subagent/agents.ts:67` reads
  `model:` from agent `.md` frontmatter only; `spawn.ts:137` applies it; `buildChildEnv()`
  (`spawn.ts:59`) inherits `PI_PROVIDER`/`PI_MODEL` untouched. No agent defined `model:`, so all
  children resolved to the parent's model. No global subagent-model var existed. The rewrite adds
  `SUBAGENT_MODEL` as an override tier (plan §1 model resolution order).
- **Extensions**: custom `subagent` (~2.5k lines, child-process spawn); `pi-permission-system`
  (config for npm pkg v46.1.1 — keep); `herdr-agent-state.ts` (live integration with herdr v0.7.3,
  installed at `~/.local/bin/herdr` with `dotfiles/herdr/.config/herdr/config.toml` — keep,
  untouched); `thinking-aside.ts` (keep).
- **Stale/redundant** (all deleted or archived per plan Section 4): corrupted
  `subagent-docs/planned-agents-and-workflows.md` (references nonexistent `~/.pi/agencies/*`);
  completed `PLAN-permission-forwarding.md`; empty `subdelegate` skill (no SKILL.md, empty
  `profiles/`); stale `missions/index` leftover + empty `intercom/extension-state/`.
- settings.json: `defaultProvider: llama-cpp-fedora`, `defaultModel: qwen4-35B-A3B` (updated by
  user separately — no work needed). No MCP configured.

## 2. Pi 1.8.0 capability research (researcher pass; local docs = primary source)

1.8.0 is the current latest release (empty Unreleased section upstream), so no API drift.
Base: `install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/docs/`.

| Goal | Native support | Consequence |
|---|---|---|
| Replayability | Full — JSONL tree sessions, `/export`, `/share`, `/tree`, `--fork` | Persist child sessions, link paths in delegation log |
| Subagent transparency | None built in ("pi skips features like sub-agents") | Custom extension required; `subscribe()` + persistent sessions make it cheap |
| Session handoff | Mechanics only (`/compact`, branch summaries, `custom_message`, `ctx.newSession({withSession})`) | Handoff-doc convention is ours to define (Section 2 of plan) |
| Lean config | SDK: `createAgentSession`, per-session model/tools, `SessionManager`, `pi.appendUsage()`, lifecycle hooks | Minimal in-process host replaces 2.5k-line spawn/RPC machinery |

Key APIs verified against docs + examples: per-session `model`/`thinkingLevel` (sdk.md ~l.102,
`examples/sdk/02-custom-model.ts`); `subscribe()` events `message_update` /
`tool_execution_start|update|end` / `agent_settled` (sdk.md, extensions.md:752-805);
`session.abort()` (sdk.md Prompting); `onUpdate` streaming contract (extensions.md:97,
2268-2300); usage attribution for nested LLM calls via combined `usage` on tool result
(extensions.md:2302); `DefaultResourceLoader` auto-discovers `~/.pi/agent/extensions/`
(`examples/sdk/06-extensions.ts` header) — pi-permission-system therefore loads into SDK child
sessions by default (no double-load via `extensionFactories`/`additionalExtensionPaths`).

**Reviewer-caught blocker (now in plan):** sibling tool calls from one assistant message execute
concurrently by default (extensions.md:979, :2209); the subagent tool must register with
`executionMode: "sequential"` (extensions.md:2322) + in-module mutex, or the process-global
depth env var races and the depth gate can be bypassed.

## 3. Handoff-convention research (researcher pass, OpenSpec-inspired)

OpenSpec's real model is 4 artifacts per change folder (proposal, delta-specs, optional design,
tasks) + living `specs/`; design and specs are explicitly skippable
(https://openspec.dev/docs/schemas/spec-driven; github.com/Fission-AI/OpenSpec docs).
Cross-framework convergence (OpenSpec, github/spec-kit, kiro.dev, BMAD counter-example): the
minimum viable core is a why/what doc + checkbox task list with embedded verification + decisions
log; prose-heavy PRD-style artifacts demonstrably degrade weaker models. Small well-named
grep-friendly files beat big indexes; agents should re-read files at session start rather than
trust self-written summaries.

Chosen convention (plan Section 2): per-feature `docs/features/<slug>/{PLAN.md,TASKS.md}` +
repo-level `docs/DECISIONS.md` + archive-on-completion. Genuinely lighter than OpenSpec (no
proposal/spec-delta layers); template-shaped skeletons designed for Qwen-class models.

Sources: openspec.dev/docs/schemas/spec-driven; github.com/Fission-AI/OpenSpec (v1.3.0 docs);
github.com/github/spec-kit templates; kiro.dev/docs/specs (+ Quick Spec);
github.com/AnasNafees1802/continuum (STATE/DECISIONS ledger pattern);
coding-agents-lab.github.io/ai-coding-agents-fundamentals/11-memory-persistence.

## 4. User decisions (2026-12-04)

1. **Model**: `qwen4-35B-A3B` default for main + all subagents; frontmatter `model:` override
   mechanism stays but no agent pins one yet (experimentation pending).
2. **Rewrite**: aggressive/clean-slate approved (in-process SDK extension, parallel mode deleted).
3. **Handoff structure**: committed per-repo, per-feature; OpenSpec-like but lighter.
4. **Keep**: herdr integration, pi-permission-system, catppuccin themes, start-work skill.
   **Delete**: subdelegate skill, corrupted planning doc, completed plan file, stale
   missions/intercom leftovers (exact paths in plan Section 4).
5. **Timeouts**: maxTurns-only for v1 — has proven sufficient; `SUBAGENT_TIMEOUT_MIN` dropped
   (future add-on path: `session.abort()`, already verified to exist).
6. **Process**: plan + this context doc committed before implementation; each phase is a separate
   commit-able unit; implementation changes left uncommitted for user review.

## 5. Review history

- Cycle 1 (reviewer, plan-review): 1 blocker (concurrent sibling tool calls vs depth-gate env
  race → `executionMode: "sequential"` + mutex), 2 majors (surface_question mechanism pinned to
  custom-entry + parent `session.abort()`; A4 extension-loading corrected), several minors — all
  folded into the plan.
- Cycle 2 (re-review): 11/12 resolved; residual step-6 contradiction + stale echoes fixed inline
  (review-loop cap reached; remaining fixes were mechanical with reviewer-specified directions).