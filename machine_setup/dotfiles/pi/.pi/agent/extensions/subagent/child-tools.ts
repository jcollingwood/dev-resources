/**
 * Child-session extension factory: registers the halt/progress tools
 * (surface_question, report_progress) into child sessions only.
 *
 * surface_question sets a process-global pendingQuestion slot (polled by the parent's
 * 50ms watchdog, which then calls session.abort() on the child) AND persists a
 * "subagent_question" custom session entry for replay. Polling is the mechanism because
 * the SDK's AgentEvent stream does not surface appended custom entries, and there is no
 * extension-side stop API. Safe because the parent's mutex serializes delegations. The
 * tool itself does not stop the session. report_progress records milestones into a
 * module-level ring buffer the parent reads for its compact running line (non-halting).
 * Both slots are cleared at the start of every child run by the parent.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface ProgressEntry {
	step: string;
	detail?: string;
	ts: number;
}

const PROGRESS_CAP = 10;

// Ring buffer of the most recent report_progress entries; the parent tool reads it
// (same in-process module) to surface the latest milestone in its running line.
export const progressEntries: ProgressEntry[] = [];

// Halt signal: surface_question sets this so the PARENT can detect it by polling.
// The SDK's AgentEvent stream does NOT surface appended custom entries, so the
// subscribe-event route is unreliable; delegations are serialized by the parent's
// mutex, so a process-global pending slot is safe (one child runs at a time).
export interface PendingQuestion {
	question: string;
	options?: string[];
	ts: number;
}
let pendingQuestion: PendingQuestion | undefined;
export function setPendingQuestion(q: PendingQuestion): void {
	pendingQuestion = q;
}
export function takePendingQuestion(): PendingQuestion | undefined {
	const q = pendingQuestion;
	pendingQuestion = undefined;
	return q;
}

export function childTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "surface_question",
		label: "Surface Question",
		description:
			"Surface a question you cannot resolve yourself to your orchestrator. Call it, then STOP immediately and end your turn with a brief summary of where you left off.",
		parameters: Type.Object({
			question: Type.String({
				description:
					"The decision or information needed from the orchestrator that cannot be resolved locally.",
			}),
			options: Type.Optional(
				Type.Array(Type.String(), { description: "Candidate answers for the orchestrator to choose from." }),
			),
		}),

		async execute(_toolCallId, params) {
			// Signal the parent first (polled), then persist durably for replay.
			setPendingQuestion({ question: params.question, options: params.options, ts: Date.now() });
			pi.appendEntry("subagent_question", {
				question: params.question,
				options: params.options,
				ts: Date.now(),
			});
			return {
				content: [
					{
						type: "text",
						text: "Question recorded and relayed to the orchestrator. STOP working now — end this turn immediately with a 2-3 sentence summary of what you completed so far and exactly which decision you need.",
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "report_progress",
		label: "Report Progress",
		description:
			"Record a milestone so your orchestrator can see what step you are on. Call at major milestones only (start, phase change, before long operations) — never per tool call. This does NOT stop your work; continue immediately after calling it.",
		parameters: Type.Object({
			step: Type.String({
				description: "Short label for the current milestone, e.g. 'implementing schema migration'.",
			}),
			detail: Type.Optional(Type.String({ description: "Optional one-line detail about this step." })),
		}),

		async execute(_toolCallId, params) {
			progressEntries.push({ step: params.step, detail: params.detail, ts: Date.now() });
			if (progressEntries.length > PROGRESS_CAP) progressEntries.shift();
			return {
				content: [{ type: "text", text: "Progress recorded. Continue working — do not stop." }],
				details: undefined,
			};
		},
	});
}