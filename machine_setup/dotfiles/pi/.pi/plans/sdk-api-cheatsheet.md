# Pi 1.8.0 SDK/Extension API Cheat Sheet — subagent rewrite

Extracted from the installed package (primary source) for the Phase 1 implementation.
PKG = `install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent` under `~/.pi/agent`.

## Imports & extension entry point

```ts
import { Type } from "typebox"; // current extension uses bare "typebox" (index.ts:26)
import {
  createAgentSession, ModelRuntime, SessionManager, DefaultResourceLoader, getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// An extension is a TS file with a default-exported factory:
export default function (pi: ExtensionAPI) { /* pi.registerTool, pi.on, pi.appendEntry, ... */ }
```

Extension discovery (docs/extensions.md:123+; examples/sdk/06-extensions.ts header):
`~/.pi/agent/extensions/`, `<cwd>/.pi/extensions/`, settings.json `"extensions"` array.
**An SDK-created child session using `DefaultResourceLoader` auto-discovers the same user
extensions** — including `pi-permission-system` — so child permission gating works with no
extra wiring. Do NOT also pass them via `extensionFactories`/`additionalExtensionPaths`
(double registration). `extensionFactories` takes inline factories `(pi) => {...}`, not paths.

## registerTool contract (extensions.md:94-97, :2268-2322; examples/sdk/06-extensions.ts)

```ts
pi.registerTool({
  name: "subagent",
  label: "Delegate to subagent",
  description: "...",
  parameters: Type.Object({ /* TypeBox; validated as JSON Schema by @earendil-works/pi-schema */ }),
  executionMode: "sequential", // REQUIRED: sibling tool calls from one assistant message run
                               // in parallel by default (extensions.md:979, :2209, :2322)
  async execute(_toolCallId, params, signal, onUpdate, ctx) {
    // onUpdate(partial) mid-run: partial patches may include
    //   content, details, structuredContent, isError, usage (extensions.md:1049)
    // final return:
    return { content: [{ type: "text", text: "..." }], details: {...},
             isError: false, usage: nestedModelUsage }; // usage = combined child usage (extensions.md:1072, :2302)
  },
});
```

- details type must be uniform across all result paths (extensions.md:2268-2300).
- Tool args are coerced before validation; `Type.Refine` does not run — check constraints in execute().
- `usage` on the result is the documented way to attribute nested-LLM-call cost.

## createAgentSession (docs/sdk.md:8-102; examples/sdk/02-custom-model.ts, 06-extensions.ts)

```ts
const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel("llama-cpp-fedora", "qwen4-35B-A3B"); // undefined if unresolvable
// modelRuntime.getAvailable() → models with valid auth

const { session } = await createAgentSession({
  model,                    // model object from modelRuntime
  thinkingLevel: "off",     // off | low | medium | high
  modelRuntime,
  // sessionManager: SessionManager.inMemory(), // omit for persistent (default)
  // resourceLoader,        // omit → DefaultResourceLoader w/ auto-discovery + default tools
});
```

Without overrides the factory creates ModelRuntime + file-backed SettingsManager + **persistent
SessionManager** + DefaultResourceLoader + default tools (sdk.md:98). Child cwd defaults to
process cwd (parent cwd for in-process children) — leave it unless a reason appears.

## Session API (sdk.md:64-85; dist/core/agent-session.d.ts:205-206)

- `await session.prompt(text)` — resolves after the run finishes (incl. auto-retries).
- `session.abort()` — stops the active operation, waits for idle (sdk.md:70).
- `session.dispose()` — call in `finally`.
- `session.sessionFile: string | undefined` and `session.sessionId: string` — **the JSONL path
  for replay links** (agent-session.d.ts:205-206). Persistent files:
  `~/.pi/agent/sessions/--<cwd-slug>--/<timestamp>_<session-id>.jsonl` (session-format.md:11).
- `session.subscribe(cb)` events used here:
  - `event.type === "message_update"` with `event.assistantMessageEvent.type === "text_delta"` → `.delta`
  - `tool_execution_start` / `tool_execution_update` / `tool_execution_end` — every finalized call
    gets `tool_execution_end`, even blocked/aborted ones (extensions.md:363-369)
  - `agent_settled` — final idle signal (`agent_end` is NOT final; extensions.md:336, :663-665)

## SessionManager (dist/core/session-manager.d.ts)

`SessionManager.create(cwd, sessionDir?)` (persistent), `.inMemory(cwd?)`, instance
`getSessionFile()`, `getSessionId()`, `getCwd()`. Default (no manager passed) is already persistent.

## Extension-side signaling

- `pi.appendEntry(customType, data?)` — durable custom entry, NOT in LLM context
  (extensions.md:1683-1689). **surface_question protocol**: child tool calls
  `pi.appendEntry("subagent_question", {question,...})`; the PARENT's `session.subscribe()`
  sees the custom entry on the child session and calls `session.abort()` on the child.
  (No extension-side "stop session" API exists — this + parent abort is THE mechanism.)
- `pi.appendUsage(record)` — session-level usage attribution (extensions.md:1701-1707); for
  tool results prefer the `usage` field on the returned result (above).
- `pi.on("tool_call", ...)` may return `{ block: true, reason }` (extensions.md, 06 example).

## Current-extension references (style + behavior to mirror)

- `import { Type } from "typebox"`; registerTool at index.ts:125 (main), :476 (`surface_question`),
  :526 (`report_progress`) — the latter two are currently registered parent-side and load into
  children because children spawn `pi` with the same extension dir; in the rewrite they move to a
  child-only factory passed via `extensionFactories` on the child's resourceLoader.
- `{previous}` substitution: index.ts:248 `step.task.replace(/\{previous\}/g, previousOutput)`.
- Chain question-halt behavior: index.ts:292-307.
- Delegation log (delegation-log.ts, keep format + add `sessionFile` field):
  `~/.local/state/pi-agent/delegations.log`, JSON line
  `{ts, mode, agents (capped 10 + "+N more"), taskHash (sha256[:12]), status, durationMs}`;
  best-effort (never throws).
- Depth gate env vars: `PI_SUBAGENT_DEPTH` (default 0), `PI_SUBAGENT_MAX_DEPTH` (default 1).
  In-process: set `process.env.PI_SUBAGENT_DEPTH = "1"` around the child run in try/finally
  (safe because the tool is registered `executionMode: "sequential"`; still add an in-module
  mutex as belt-and-braces). Children re-load the extension via auto-discovery and skip
  re-registering `subagent` when depth >= max.