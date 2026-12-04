/**
 * thinking-aside.ts — render model thinking blocks as Markdown blockquotes,
 * giving them a "│ " left rail plus the dimmer mdQuote color and italic style.
 * Visually subordinate to normal assistant text. (Extracted from
 * distinct-style.ts.bak; boxed tool shells intentionally omitted.)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Prefix every line with "> " so the Markdown renderer draws a blockquote.
 * Empty lines become ">" to keep the quote contiguous across paragraphs.
 * Pure function of the current full text, so it is safe to re-run on every
 * streaming update (no state).
 */
function thinkingAside(markdown: string): string {
	return markdown.split("\n").map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n");
}

export default function (pi: ExtensionAPI) {
	// Only touch the assistant-thinking stream so user/assistant text is untouched.
	pi.registerMarkdownTransformer(
		(markdown, ctx) => (ctx.messageType === "assistant-thinking" ? thinkingAside(markdown) : markdown),
	);
}
