/**
 * Subagent Tool (in-process SDK rewrite) — orchestration entry point.
 *
 * Spawns child sessions in-process via createAgentSession(). Children auto-discover
 * user extensions; the child-only factory in ./child-tools.ts (surface_question,
 * report_progress) is passed via extensionFactories so it is NOT registered in the
 * parent and does not double-register via auto-discovery.
 *
 * Modes:
 *   - single: { agent, task, maxTurns?, feature? }
 *   - chain:  { chain: [{ agent, task, maxTurns?, feature? }, ...] }
 *             — later steps consume earlier outputs via the {previous} placeholder.
 *
 * Sibling modules (this file is orchestration only):
 *   config.ts       env/policy constants parsed at load
 *   agents.ts       agent discovery + frontmatter parsing
 *   log.ts          append-only JSONL delegation log
 *   child-tools.ts  child-session extension factory + progress ring buffer
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	getAgentDir,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentConfig, discoverAgents } from "./agents.ts";
import { childTools, progressEntries, takePendingQuestion } from "./child-tools.ts";
import { SUBAGENT_MAX_DEPTH, SUBAGENT_MAX_TURNS, SUBAGENT_MODEL, SUBAGENT_STORED_MSG_CAP } from "./config.ts";
import { logDelegation } from "./log.ts";

// ---------------------------------------------------------------------------
// Shared result plumbing
// ---------------------------------------------------------------------------

interface StepResult {
	agent: string;
	sessionFile?: string;
	finalText: string;
	status: "ok" | "error" | "question" | "max_turns";
	usage?: unknown;
}

interface SubagentDetails {
	mode: "single" | "chain";
	agents: string[];
	sessionFile?: string;
	progress?: string;
	status: "ok" | "error" | "question" | "max_turns";
}

/**
 * Sum per-step usage objects into one valid Usage (pi-ai types.d.ts:303: numeric token
 * fields + a nested `cost` object). Returns undefined unless EVERY source carries the
 * full shape — the TUI footer reads usage.cost.total unguarded, so a partial object
 * crashes rendering. Never emit a shape we can't fully populate.
 */
function sumUsage(usages: unknown[]): unknown {
	const objs = usages.filter((u): u is Record<string, any> => !!u && typeof u === "object");
	if (objs.length === 0) return undefined;
	const numFields = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
	const costFields = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
	for (const u of objs) {
		if (!u.cost || typeof u.cost !== "object" || typeof u.totalTokens !== "number") return undefined;
	}
	const out: Record<string, any> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (const u of objs) {
		for (const k of numFields) if (typeof u[k] === "number") out[k] += u[k];
		for (const k of costFields) if (typeof u.cost[k] === "number") out.cost[k] += u.cost[k];
	}
	return out;
}

/** Cap a list of message/line segments for embedding in persisted details: first 3 + last (N-3). */
function capStoredText(text: string): { text: string; elided: boolean } {
	const lines = text.split("\n");
	const cap = SUBAGENT_STORED_MSG_CAP;
	if (lines.length <= cap) return { text, elided: false };
	const head = lines.slice(0, 3);
	const tail = lines.slice(lines.length - (cap - 3));
	return { text: [...head, `… ${lines.length - cap} lines elided …`, ...tail].join("\n"), elided: true };
}

/** Clamp a caller's maxTurns against the org ceiling; ceiling 0 means "no limit". */
function resolveMaxTurns(requested: number | undefined): number | undefined {
	if (SUBAGENT_MAX_TURNS > 0) {
		if (requested === undefined) return SUBAGENT_MAX_TURNS;
		return Math.min(requested, SUBAGENT_MAX_TURNS);
	}
	return requested;
}

// ---------------------------------------------------------------------------
// ModelRuntime (module-level, cached across delegations)
// ---------------------------------------------------------------------------

let modelRuntimePromise: Promise<ModelRuntime> | undefined;
function getModelRuntime(): Promise<ModelRuntime> {
	if (!modelRuntimePromise) modelRuntimePromise = ModelRuntime.create();
	return modelRuntimePromise;
}

/**
 * Resolve a child model string ("provider/id" or bare "id") against a runtime.
 * `preferredProvider` comes from the parent session/settings when readable.
 */
async function resolveModel(modelStr: string, preferredProvider: string | undefined) {
	const runtime = await getModelRuntime();
	let provider = preferredProvider;
	let id = modelStr;
	if (modelStr.includes("/")) {
		const idx = modelStr.indexOf("/");
		provider = modelStr.slice(0, idx);
		id = modelStr.slice(idx + 1);
	}
	if (!provider) return undefined;
	return runtime.getModel(provider, id);
}

// ---------------------------------------------------------------------------
// In-module mutex: serialize delegations (depth env is process-global).
// ---------------------------------------------------------------------------

let mutexTail: Promise<unknown> = Promise.resolve();

// ---------------------------------------------------------------------------
// feature param: best-effort session-log append to <cwd>/<feature>/TASKS.md
// ---------------------------------------------------------------------------

function appendFeatureSessionLog(feature: string | undefined, agent: string, finalText: string): void {
	if (!feature) return;
	try {
		const cwd = process.cwd();
		const dir = path.resolve(cwd, feature);
		// Trust boundary: the feature path comes from the LLM — confine writes to cwd.
		if (dir !== cwd && !dir.startsWith(cwd + path.sep)) return;
		const file = path.join(dir, "TASKS.md");
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		const block =
			`### ${agent} — ${new Date().toISOString()}\n\n${finalText.split("\n").slice(0, 40).join("\n")}\n\n`;
		let existing = "";
		try {
			existing = fs.readFileSync(file, "utf-8");
		} catch {
			/* create below */
		}
		const section = "## Session log";
		if (!existing.includes(section)) {
			existing = existing.trimEnd() + (existing ? "\n\n" : "") + section + "\n\n";
		}
		fs.writeFileSync(file, existing.trimEnd() + "\n\n" + block, "utf-8");
	} catch {
		/* never fail the delegation on doc errors */
	}
}

// ---------------------------------------------------------------------------
// Question formatting (mirrors the previous file's UNRESOLVED QUESTION banner)
// ---------------------------------------------------------------------------

interface QuestionData {
	question: string;
	options?: string[];
}

function formatQuestionBanner(questions: QuestionData[], agent: string, mode: "single" | "chain", stepIndex: number, stepCount: number): string {
	const qList = questions
		.map((q, i) => {
			const opts = q.options?.length ? `\n  Options: ${q.options.map((o, j) => `${j + 1}) ${o}`).join("; ")}` : "";
			return `${i + 1}. ${q.question}${opts}`;
		})
		.join("\n");
	const prefix =
		mode === "chain" && stepCount > 1
			? `Chain stopped at step ${stepIndex} (${agent}): awaiting answer to:`
			: "⚠ CHILD HALTED WITH UNRESOLVED QUESTION(S):";
	return [
		prefix,
		qList,
		`To continue: re-invoke ${mode === "chain" ? "the chain" : agent} with the answer appended to the task (e.g. "Answer to your question '...' is ... — continue"). If you can't decide, ask the user first.`,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Child-run state machine driven by session.subscribe()
// ---------------------------------------------------------------------------

interface RunState {
	turnCount: number;
	toolStartCount: number;
	lastText: string; // last-line buffer for the progress line
	messageSegments: string[]; // text segments per assistant message boundary
	currentSegment: string;
	usage: unknown;
	questions: QuestionData[];
	aborted: boolean;
}

function attachTracker(session: { subscribe: (cb: (ev: any) => void) => void }, state: RunState): void {
	session.subscribe((ev: any) => {
		try {
			const type = ev?.type as string | undefined;
			if (type === "message_update" && ev?.assistantMessageEvent?.type === "text_delta") {
				const delta: string = ev.assistantMessageEvent.delta ?? "";
				state.currentSegment += delta;
				const trimmed = delta.trimEnd();
				if (trimmed) {
					const lastLine = trimmed.split("\n").pop() ?? trimmed;
					state.lastText = lastLine.slice(0, 200);
				}
			} else if (type === "message_start" || type === "message_end") {
				// Assistant-message boundary: flush the segment so the final message
				// stays isolated; usage may ride on the end event.
				if (state.currentSegment) {
					state.messageSegments.push(state.currentSegment);
					state.currentSegment = "";
				}
				if (ev?.message?.usage) state.usage = ev.message.usage;
			} else if (type === "tool_execution_start") {
				state.toolStartCount++;
			} else if (type === "turn_start") {
				// One LLM response + its tool calls = one turn (pi-agent-core AgentEvent).
				state.turnCount++;
			} else if (type === "agent_end" || type === "agent_settled") {
				// Flush any trailing segment; capture usage if the event carries it.
				if (type === "agent_end" && state.currentSegment) {
					state.messageSegments.push(state.currentSegment);
					state.currentSegment = "";
				}
				if (ev?.usage) state.usage = ev.usage;
				else if (ev?.message?.usage) state.usage = ev.message.usage;
			}
		} catch {
			/* progress tracking must never break the child run */
		}
	});
}

/** Final assistant text: concatenation of the last message segment, with fallbacks. */
function extractFinalText(state: RunState): string {
	if (state.messageSegments.length > 0) {
		return state.messageSegments[state.messageSegments.length - 1].trim();
	}
	if (state.currentSegment.trim()) return state.currentSegment.trim();
	return state.lastText;
}

interface StepOutcome {
	status: "ok" | "error" | "question" | "max_turns";
	finalText: string;
	sessionFile?: string;
	usage?: unknown;
	errorText?: string;
	questions?: QuestionData[];
}

/** Run one child step in-process. Never throws: all failures are returned as outcomes. */
async function runChildStep(opts: {
	agent: AgentConfig;
	task: string;
	maxTurns: number | undefined;
	modelStr: string | undefined; // frontmatter or SUBAGENT_MODEL override; undefined = inherit parent
	fallbackModel: unknown; // parent session's model object (settings default path)
	preferredProvider: string | undefined;
	onUpdate?: (partial: { content?: unknown[]; details?: SubagentDetails }) => void;
	baseDetails: Omit<SubagentDetails, "sessionFile" | "progress" | "status">;
}): Promise<StepOutcome> {
	const { agent, task, maxTurns, modelStr, fallbackModel, preferredProvider, onUpdate, baseDetails } = opts;

	// Model resolution: frontmatter → SUBAGENT_MODEL env → parent session's model (settings default).
	// An explicit override that fails to resolve is a hard error; only the no-override path uses
	// the parent's live model object.
	let model: unknown;
	if (modelStr) {
		model = await resolveModel(modelStr, preferredProvider).catch(() => undefined);
		if (!model) {
			const source = agent.model ? "agent frontmatter model" : "SUBAGENT_MODEL env";
			return {
				status: "error",
				finalText: "",
				errorText: `Unresolvable model "${modelStr}" (source: ${source}). Fix the model string or auth; no silent fallback is performed.`,
			};
		}
	} else if (fallbackModel) {
		model = fallbackModel;
	} else {
		return {
			status: "error",
			finalText: "",
			errorText: "No model override and no resolvable parent-session model to inherit (settings default missing?).",
		};
	}

	let session: any;
	const state: RunState = {
		turnCount: 0,
		toolStartCount: 0,
		lastText: "",
		messageSegments: [],
		currentSegment: "",
		usage: undefined,
		questions: [],
		aborted: false,
	};

	const emitProgress = () => {
		if (!onUpdate) return;
		const latest = progressEntries[progressEntries.length - 1];
		const milestone = latest ? ` [${latest.step}${latest.detail ? `: ${latest.detail}` : ""}]` : "";
		const progress = `${agent.name}: ${state.lastText || `turn ${state.turnCount}`}${milestone}`;
		try {
			onUpdate({
				content: [{ type: "text", text: `→ ${agent.name}: turn ${state.turnCount} (${state.toolStartCount} tool calls)${milestone}` }],
				details: { ...baseDetails, progress, status: "ok" },
			});
		} catch {
			/* onUpdate must never break the child run */
		}
	};

	// Clear shared child-state slots so nothing leaks from a previous delegation
	// (delegations are mutex-serialized, so one child runs at a time).
	takePendingQuestion();
	progressEntries.length = 0;

	const prevDepth = process.env.PI_SUBAGENT_DEPTH;
	const baseDepth = Math.max(0, Math.floor(parseInt(prevDepth ?? "0", 10) || 0));
	process.env.PI_SUBAGENT_DEPTH = String(baseDepth + 1);
	try {
		const resourceLoader = new DefaultResourceLoader({
			cwd: process.cwd(),
			agentDir: getAgentDir(),
			extensionFactories: [childTools],
		});
		await resourceLoader.reload();
		const created = await createAgentSession({
			model,
			thinkingLevel: "off",
			modelRuntime: await getModelRuntime(),
			resourceLoader,
		});
		session = created.session;

		attachTracker(session, state);

		// Watchdog: enforces maxTurns and detects surface_question halts by polling the
		// shared in-process signal (the AgentEvent stream does not surface custom entries).
		let maxTurnsHit = false;
		let lastEmit = 0;
		const turnWatch = setInterval(() => {
			const q = takePendingQuestion();
			if (q && !state.aborted) {
				state.questions.push({ question: q.question, options: q.options });
				state.aborted = true;
				void session.abort();
				return;
			}
			if (maxTurns !== undefined && state.turnCount > maxTurns && !state.aborted) {
				maxTurnsHit = true;
				state.aborted = true;
				void session.abort();
				return;
			}
			// Throttled progress emit (~1.5s) — never per text delta.
			const now = Date.now();
			if (now - lastEmit > 1500) {
				lastEmit = now;
				emitProgress();
			}
		}, 50);

		try {
			await session.prompt(task);
		} finally {
			clearInterval(turnWatch);
		}

		if (maxTurnsHit) {
			return {
				status: "max_turns",
				finalText: extractFinalText(state),
				sessionFile: session.sessionFile,
				usage: state.usage,
				errorText: `max turns exceeded (${maxTurns})`,
			};
		}
		if (state.questions.length > 0) {
			return {
				status: "question",
				finalText: extractFinalText(state),
				sessionFile: session.sessionFile,
				usage: state.usage,
				questions: state.questions,
			};
		}
		return {
			status: "ok",
			finalText: extractFinalText(state),
			sessionFile: session.sessionFile,
			usage: state.usage,
		};
	} catch (err) {
		return {
			status: "error",
			finalText: "",
			sessionFile: session?.sessionFile,
			errorText: err instanceof Error ? err.message : String(err),
		};
	} finally {
		try {
			await session?.dispose();
		} catch {
			/* dispose best-effort */
		}
		if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = prevDepth;
	}
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// Nesting gate: children re-load this extension via auto-discovery and must not re-register.
	// Read depth dynamically from env (NOT a module-load constant): if the loader reuses a
	// cached module instance for the child, a stale SUBAGENT_DEPTH would silently disable
	// the recursion guard.
	const currentDepth = Math.max(0, Math.floor(parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0));
	if (currentDepth >= SUBAGENT_MAX_DEPTH) return;

	let discoveredAgents: AgentConfig[] = [];
	try {
		discoveredAgents = discoverAgents(process.cwd(), "user").agents;
	} catch {
		/* malformed agent files — leave the list empty; per-call validation will report */
	}

	const agentListLine =
		discoveredAgents.length > 0
			? `Available agents: ${discoveredAgents.map((a) => `${a.name} (${a.description.replace(/\s+/g, " ").trim()})`).join("; ")}.`
			: "Available agents: none discovered.";

	const description = [
		"Delegate a task to a specialized subagent (isolated in-process session; returns a distilled report).",
		agentListLine,
		"Modes: single (agent + task) for one agent; chain ([{agent,task}]) when a later step consumes an earlier output via the {previous} placeholder.",
		"maxTurns caps a child's assistant turns; set ~5-8 for lookups, ~20-30 for coding tasks.",
	].join(" ");

		// Flat all-optional schema (Type.Union broke argument passing in practice — the
		// harness/pi-schema path does not handle anyOf tool schemas reliably). Shape
		// validation ({agent,task} XOR {chain:[...]}) happens in execute(), which returns
		// isError for invalid combinations — per the docs' guidance to check constraints
		// the schema can't express.
		const ChainStep = Type.Object({
			agent: Type.String({ description: "Name of the agent to invoke" }),
			task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
			maxTurns: Type.Optional(Type.Number({ minimum: 1, description: "Cap on assistant turns for this step (an env ceiling may apply)." })),
			feature: Type.Optional(Type.String({ description: "Optional feature folder (e.g. docs/features/my-feature) whose TASKS.md receives a session-log result block." })),
		});

	pi.registerTool({
		name: "subagent",
		label: "Delegate to subagent",
		description,
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (single mode)." })),
			task: Type.Optional(Type.String({ description: "Task to delegate (single mode)." })),
			chain: Type.Optional(Type.Array(ChainStep, { description: "Sequential steps; later steps consume earlier outputs via the {previous} placeholder." })),
			maxTurns: Type.Optional(Type.Number({ minimum: 1, description: "Cap on assistant turns (single mode; an env ceiling may apply)." })),
			feature: Type.Optional(Type.String({ description: "Optional feature folder (e.g. docs/features/my-feature) whose TASKS.md receives a session-log result block." })),
		}),
		executionMode: "sequential",

		async execute(_toolCallId, params: any, _signal, onUpdate, ctx: any) {
			const steps: { agent: string; task: string; maxTurns?: number; feature?: string }[] = Array.isArray(params?.chain)
				? params.chain
				: params?.agent && params?.task
					? [{ agent: params.agent, task: params.task, maxTurns: params.maxTurns, feature: params.feature }]
					: [];
			const mode: "single" | "chain" = steps.length > 1 || Boolean(params?.chain) ? "chain" : "single";
			const agents = steps.map((s) => s.agent);
			const joinedTasks = steps.map((s) => s.task).join("\n");
			const execStart = Date.now();

			if (steps.length === 0) {
				logDelegation(mode, [], joinedTasks, "error", Date.now() - execStart);
				return {
					content: [{ type: "text", text: "Invalid parameters. Provide either {agent, task} or {chain: [{agent, task}, ...]}." }],
					details: { mode, agents: [], status: "error" } as SubagentDetails,
					isError: true,
				};
			}

			const knownNames = new Map(discoveredAgents.map((a) => [a.name, a]));
			for (const s of steps) {
				if (!knownNames.has(s.agent)) {
					const available = discoveredAgents.map((a) => a.name).join(", ") || "none";
					logDelegation(mode, agents, joinedTasks, "error", Date.now() - execStart);
					return {
						content: [{ type: "text", text: `Unknown agent "${s.agent}". Available agents: ${available}` }],
						details: { mode, agents, status: "error" } as SubagentDetails,
						isError: true,
					};
				}
			}

			// Serialize delegations: PI_SUBAGENT_DEPTH is process-global.
			const run = mutexTail.then(async () => {
				const results: StepResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < steps.length; i++) {
					const step = steps[i];
					const agent = knownNames.get(step.agent)!;
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);
					const baseDetails: Omit<SubagentDetails, "sessionFile" | "progress" | "status"> = { mode, agents };

					const stepUpdate = onUpdate
						? (partial: { content?: unknown[]; details?: SubagentDetails }) => {
								onUpdate({
									content: partial.content,
									details: { ...partial.details, ...(results.length > 0 ? { sessionFile: results[results.length - 1].sessionFile } : {}) },
								});
							}
						: undefined;

					const outcome = await runChildStep({
						agent,
						task: taskWithContext,
						maxTurns: resolveMaxTurns(step.maxTurns),
						modelStr: agent.model ?? SUBAGENT_MODEL,
						fallbackModel: ctx?.model,
						preferredProvider: ctx?.model?.provider ?? (typeof ctx?.settings?.defaultProvider === "string" ? ctx.settings.defaultProvider : undefined),
						onUpdate: stepUpdate,
						baseDetails,
					});

					const capped = capStoredText(outcome.finalText);

					if (outcome.status === "error") {
						logDelegation(mode, agents, joinedTasks, "error", Date.now() - execStart, outcome.sessionFile);
						return {
							content: [
								{ type: "text", text: `Step ${i + 1} (${step.agent}) failed: ${outcome.errorText}` },
							],
							details: { ...baseDetails, sessionFile: outcome.sessionFile, status: "error" } as SubagentDetails,
							isError: true,
						};
					}
					if (outcome.status === "max_turns") {
						logDelegation(mode, agents, joinedTasks, "error", Date.now() - execStart, outcome.sessionFile);
						return {
							content: [
								{
									type: "text",
									text: `Step ${i + 1} (${step.agent}) stopped: max turns exceeded. ${outcome.errorText ?? ""}\n\n${capped.text}`.trimEnd(),
								},
							],
							details: { ...baseDetails, sessionFile: outcome.sessionFile, status: "max_turns" } as SubagentDetails,
							isError: true,
						};
					}
					if (outcome.status === "question") {
						appendFeatureSessionLog(step.feature, step.agent, capped.text);
						logDelegation(mode, agents, joinedTasks, "question", Date.now() - execStart, outcome.sessionFile);
						return {
							content: [
								{
									type: "text",
									text: formatQuestionBanner(outcome.questions ?? [], step.agent, mode, i + 1, steps.length),
								},
							],
							details: { ...baseDetails, sessionFile: outcome.sessionFile, status: "question" } as SubagentDetails,
						};
					}

					// ok
					appendFeatureSessionLog(step.feature, step.agent, capped.text);
					previousOutput = outcome.finalText;
					results.push({
						agent: step.agent,
						sessionFile: outcome.sessionFile,
						finalText: capped.text,
						status: "ok",
						usage: outcome.usage,
					});
				}

				const last = results[results.length - 1];
				const sessionLine = last.sessionFile ? `\n\nSession: ${last.sessionFile}` : "";
				const result: any = {
					content: [{ type: "text", text: `${last.finalText || "(no output)"}${sessionLine}` }],
					details: { ...{ mode, agents }, sessionFile: last.sessionFile, status: "ok" } as SubagentDetails,
				};
				const combinedUsage = sumUsage(results.map((r) => r.usage));
				if (combinedUsage !== undefined) result.usage = combinedUsage;
				logDelegation(mode, agents, joinedTasks, "ok", Date.now() - execStart, last.sessionFile);
				return result;
			});

			mutexTail = run.catch(() => undefined);
			return run;
		},
	});
}