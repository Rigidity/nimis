import type { Nodes, Root } from "mdast";
import { parseReply } from "./speakable";

/**
 * Headlines: a reply in one short line, for where there's no room (or time) for all of it: a
 * notification, a sidebar row's tooltip, the "needs you" list, and later a glasses display. The full
 * reply is a tap away, in its thread.
 *
 * Every reply gets one by rule (replyHeadline), at once and for free. With Settings.modelHeadlines on,
 * the utility model rewrites the assistant's (see headlinePrompt), replacing the rule's when it's ready.
 */

/** The longest headline, in characters: a notification's first line, or a glance. */
export const HEADLINE_CHARS = 100;

/** The most of a reply the headline model is given: its start says what it's about. */
export const HEADLINE_INPUT_CHARS = 6_000;

/** Where a sentence ends: not after an abbreviation ("vs.", "e.g."), nor before a lowercase word. */
export const SENTENCE_END = /(?<=[.!?…])(?<!\b(?:e\.g|i\.e|vs|etc|approx|cf)\.)\s+(?=[^\s\p{Ll}])/u;

/** Openers that say nothing on their own. */
const FILLER = /^(?:done|all done|all set|ok(?:ay)?|sure|got it|great|perfect|alright|yes|yep|no problem|understood|good news|update|summary|tl;?dr|overview|status|results?|findings|what changed|changes|here(?:'|’)s (?:what|the|a|an|my)\b.*)[.!:]*$/i;

/**
 * A reply's headline by rule: its first sentence that says something, skipping filler ("Done.",
 * "Here's what I found:"), headings (labels like "Plan", not answers), lead-ins that end in a
 * colon, and code and tables, cut to HEADLINE_CHARS. Plain text, with the reply's own wording. Empty for a reply with no
 * prose at all.
 */
function sentencesOf(markdown: string | Root) {
  const root = typeof markdown === "string" ? parseReply(markdown) : markdown;
  const blocks: { text: string; heading: boolean }[] = [];
  function visit(node: Nodes): void {
    switch (node.type) {
      case "heading":
      case "paragraph":
        blocks.push({ text: plain(node).replace(/\s+/g, " ").trim(), heading: node.type === "heading" });
        break;
      case "code":
      case "table":
      case "html":
      case "definition":
        break;
      default:
        if ("children" in node) node.children.forEach(visit);
    }
  }
  visit(root);
  return blocks.filter((b) => b.text).flatMap((b) => b.text.split(SENTENCE_END).map((text) => ({ text, heading: b.heading })));
}

/** Only a standalone final paragraph can opt in. Never read markers in examples, quotes or lists. */
export function replyChoice(root: Root, markdown: string): string | undefined {
  const last = root.children.at(-1);
  if (last?.type !== "paragraph" || !last.position || last.position.start.column !== 1
    || last.position.start.line !== last.position.end.line) return;
  const line = markdown.slice(last.position.start.offset, last.position.end.offset);
  if (!line.startsWith("**Your choice:** ") || last.children[0]?.type !== "strong") return;
  const choice = last.children.slice(1).map(plain).join("").trim();
  return choice && choice.length <= 500 ? choice : undefined;
}

export function replyHeadline(markdown: string | Root): string {
  const sentences = sentencesOf(markdown);
  const said = sentences.find((s) => !s.heading && !FILLER.test(s.text) && !/:$/.test(s.text) && /\p{L}/u.test(s.text));
  return clipHeadline(said?.text ?? sentences.find((s) => !s.heading)?.text ?? sentences[0]?.text ?? "");
}

/** `text` as one line of at most HEADLINE_CHARS, cut at a word with an ellipsis when it's longer. */
export function clipHeadline(text: string): string {
  const line = text.replace(/\s+/g, " ").trim().replace(/:$/, ".");
  if (line.length <= HEADLINE_CHARS) return line;
  const head = line.slice(0, HEADLINE_CHARS - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > HEADLINE_CHARS / 2 ? head.slice(0, space) : head).replace(/[\s,;:.]+$/, "")}…`;
}

/** The visible text of a node: link and emphasis text, code as written, images by their description. */
function plain(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break") return " ";
  if (node.type === "html") return "";
  return "children" in node ? node.children.map(plain).join("") : "";
}

/** The headline model's instructions. */
export const HEADLINE_PROMPT = `You write the headline of a reply from a personal assistant (an AI agent that runs coding work for its user), shown alone where only one short line fits: a phone notification, a lock screen, a glance at smart glasses. The user taps it to read the whole reply.

Rules:
- One line, at most 12 words and ${HEADLINE_CHARS - 10} characters.
- Put urgent blockers and decisions first.
- Lead with the answer, the outcome, or what the user needs to do: "PR #244 merged; nothing waiting on you", not "Update on the PRs".
- Keep the names, numbers and decisions that matter. Drop filler, hedging and pleasantries.
- If the reply asks the user something, the headline is that question.
- Plain text: no markdown, quotes, emoji or trailing period.

Reply with the headline only.`;

/** The headline model's prompt for `reply`. */
export function headlineInput(reply: string): string {
  const text = reply.length > HEADLINE_INPUT_CHARS ? `${reply.slice(0, HEADLINE_INPUT_CHARS)}\n\n[The reply goes on.]` : reply;
  return `<reply>\n${text}\n</reply>`;
}

/** The headline in the model's answer, or null when it gave none worth showing. */
export function readHeadline(answer: string): string | null {
  const line = answer
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  const text = line
    .replace(/^(?:headline:\s*)/i, "")
    .replace(/^[#>\s]+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
  return /\p{L}/u.test(text) ? clipHeadline(text) : null;
}
