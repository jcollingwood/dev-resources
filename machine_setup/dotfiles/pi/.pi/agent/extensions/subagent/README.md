# subagent extension

Delegates tasks to specialized agents (from `agent/agents/*.md`) as **in-process SDK
sessions** (`createAgentSession` on the pi SDK) — no child processes. Two modes:

- **Single**: `{ agent: "name", task: "..." }` — one agent, one task.
- **Chain**: `{ chain: [{ agent, task }, ...] }` — steps run sequentially; a chain step's
  task may contain `{previous}`, substituted with the final assistant text of the prior
  step. Both step shapes carry an optional `maxTurns` (capped by `SUBAGENT_MAX_TURNS`)
  and an optional `feature: "docs/features/<slug>"` (appends a result block to that
  feature's `TASKS.md` § Session log).

There is no parallel mode: the local llama.cpp backend serves one inference at a time.
The tool is registered `executionMode: "sequential"` and depth env mutations are
mutex-protected.

## File layout

| File | Role |
|---|---|
| `index.ts` | Tool registration, depth gate, single/chain orchestration, `subscribe`→`onUpdate` progress bridge, feature-doc append, question-halt protocol. |
| `agents.ts` | Frontmatter discovery/parse of `agent/agents/*.md` (name, description, tools allowlist, optional `model`). |
| `config.ts` | The five policy vars below, parsed once at module load. |
| `log.ts` | Append-only JSONL delegation log (see format below). |
| `child-tools.ts` | Extension factory registering `surface_question`/`report_progress` in child sessions only (passed via `extensionFactories` on the child's resource loader). |

## Policy vars

| Var | Default | Meaning |
|---|---|---|
| `PI_SUBAGENT_MAX_DEPTH` | `1` | Nesting-depth ceiling: a session registers the tool iff its depth < this. |
| `PI_SUBAGENT_DEPTH` | `0` | Current nesting depth (internal). The parent sets this around the in-process child run, then restores it. |
| `PI_SUBAGENT_STORED_MSGS` | `60` | Stored-message cap per child result (floor 10; first 3 + last N−3). Bounds session JSONL growth. |
| `SUBAGENT_MAX_TURNS` | unlimited | Env ceiling on the per-step `maxTurns` param — the only runaway guard on a local backend. |
| `SUBAGENT_MODEL` | unset | Model override for children. |

Dropped in the rewrite: `SUBAGENT_TIMEOUT_MIN`, `SUBAGENT_PARALLEL`, `SUBAGENT_NUDGE*`,
`SUBAGENT_RPC`, `PI_SUBAGENT_UI_RELAY` (child-process mechanics; in-process sessions
don't need them).

## Model resolution order

1. Agent frontmatter `model:` (per-agent override).
2. `SUBAGENT_MODEL` env.
3. Settings default (`llama-cpp-fedora` / `qwen4-35B-A3B` in `settings.json`).

Unresolvable model (frontmatter or env names something `getModel` can't resolve) fails
the delegation fast with an error naming the bad source — never a silent fallback.

## Question-halt protocol

Child sessions get `surface_question` (via the `child-tools.ts` factory). When the child
calls it, the tool sets a process-global pending-question slot (polled by the parent's
50ms watchdog) and appends a `subagent_question` custom session entry for replay; the
watchdog calls `session.abort()` on the child session. (Polling, not subscribe events:
the SDK's AgentEvent stream does not surface appended custom entries.)
Chains stop cleanly (not an error): the delegation is logged with status `"question"` and
the tool returns an UNRESOLVED QUESTION banner with the question + candidate options and
re-dispatch guidance. `report_progress` is non-halting: entries go into a cap-10 ring
buffer surfaced in the parent's compact running line.

## Delegation log

`~/.local/state/pi-agent/delegations.log` — one JSON line per delegation, best-effort
(never breaks the tool call):

```json
{"ts":1733300000000,"mode":"chain","agents":["designer","reviewer"],"taskHash":"ab12cd34ef56","status":"ok","durationMs":123456,"sessionFile":"/home/user/.pi/agent/sessions/--path--/2026-12-04T12-00-00_<session-id>.jsonl"}
```

Fields: `ts`, `mode` (`single` | `chain`), `agents` (capped at 10 + `"+N more"`),
`taskHash` (sha256 of the task text, first 12 hex chars), `status` (`ok` | `error` |
`question`), `durationMs`, `sessionFile` (new; the child's session JSONL path — resume it
to replay/continue any delegation). `sessionFile` is omitted from the line when unknown,
so older `jq -r .status`-style readers are unaffected.

Weekly review example:

```sh
jq -r '[.ts, .mode, .status, .durationMs] | @tsv' ~/.local/state/pi-agent/delegations.log
```