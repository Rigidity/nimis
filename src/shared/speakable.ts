import type { Nodes, PhrasingContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Parse the complete reply before either the voice shortcut or Read aloud splits it for speech. */
export function speakableText(markdown: string): string {
  const root = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const paragraphs: string[] = [];

  function visit(node: Nodes): void {
    switch (node.type) {
      case "heading":
      case "paragraph": {
        const text = sentence(inline(node.children).replace(/\s+/g, " "));
        if (text) paragraphs.push(text);
        break;
      }
      case "code": {
        const lines = node.value ? node.value.split(/\r\n?|\n/).length : 0;
        paragraphs.push(lines === 1 ? "A line of code." : `A code block, ${lines} lines.`);
        break;
      }
      case "table": {
        const rows = node.children.length - 1; // Exclude the header.
        paragraphs.push(rows === 1 ? "A table with one row." : `A table with ${rows} rows.`);
        break;
      }
      default:
        if ("children" in node) node.children.forEach(visit);
    }
  }

  visit(root);
  return paragraphs.join("\n\n");
}

// Join prose across formatting boundaries (PR **#42**), keeping code out of pronunciation rules.
function inline(nodes: PhrasingContent[]): string {
  let result = "";
  let prose = "";
  function flush() {
    result += prose
      .replace(/\b(?:PR|pull request)\s*#\s*(\d+)\b/gi, "pull request $1")
      .replace(/\bPR\s+(\d+)\b/g, "pull request $1")
      .replace(/\s*(?:→|->|=>)\s*/g, " to ");
    prose = "";
  }

  function visit(node: PhrasingContent): void {
    switch (node.type) {
      case "text":
        // GFM leaves addresses without a scheme or www prefix as plain text.
        prose += shortenPaths(node.value.replace(/\bgithub\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\b(?:[/?#][^\s)]*)?/gi, "pull request $1"));
        break;
      case "inlineCode":
        flush();
        // Shorten standalone paths, never fragments of expressions, URLs or globs.
        result += /^[\w.@~/-]+(?::\d+(?::\d+)?)?$/.test(node.value) ? shortenPaths(node.value) : node.value;
        break;
      case "image":
      case "imageReference":
        prose += node.alt ?? "";
        break;
      case "break":
        prose += " ";
        break;
      case "link":
      case "linkReference": {
        let child = node.children.length === 1 ? node.children[0] : undefined;
        while (child && "children" in child && child.children.length === 1) child = child.children[0];
        if (child?.type === "text") {
          if (/^(?:https?:\/\/|www\.)\S+$/i.test(child.value)) {
            prose += address(child.value);
            break;
          }
          if (node.type === "link" && /^#\d+$/.test(child.value) && githubPull(node.url) && !/\b(?:PR|pull request)\s*$/i.test(prose)) {
            prose += "pull request ";
          }
        }
        node.children.forEach(visit);
        break;
      }
      default:
        if ("children" in node) node.children.forEach(visit);
    }
  }

  nodes.forEach(visit);
  flush();
  return result;
}

function githubPull(url: string): string | undefined {
  return /^(?:https?:\/\/)?(?:www\.)?github\.com\/[^/?#]+\/[^/?#]+\/pull\/(\d+)(?:[/?#]|$)/i.exec(url)?.[1];
}

function address(url: string): string {
  const pull = githubPull(url);
  if (pull) return `pull request ${pull}`;
  const host = url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0]!.replace(/^www\./i, "");
  return `a link to ${host}`;
}

/**
 * File paths in `text` shortened to the file's name (`src/main/speech.ts:42` to `speech.ts`): what a
 * listener needs, without every folder spelled out. Only what's clearly a path: one that starts at a
 * folder (`/`, `~/`, `./`), or has two slashes or more, or names a file with an extension.
 * "and/or" and dates stay.
 */
export function shortenPaths(text: string): string {
  return text.replace(/(?:~|\.{1,2})?\/?(?:[\w.@-]+\/)+[\w.@-]+(?::\d+(?::\d+)?)?/g, (path) => {
    const bare = path.replace(/:\d+(?::\d+)?$/, "");
    const parts = bare.split("/").filter(Boolean);
    const name = parts.at(-1)!;
    const rooted = /^(~|\.{1,2})?\//.test(bare);
    if (!rooted && parts.length < 3 && !/\.\w{1,6}$/.test(name)) return path;
    // A date, or a fraction.
    if (parts.every((p) => /^\d+$/.test(p))) return path;
    return name;
  });
}

/** `text` as a sentence: ending in punctuation, so the voice pauses after it. */
function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?:;…]["')\]]*$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The longest piece spoken at once, past which a sentence is cut at a comma or a space. */
const MAX_PIECE = 400;
/** How long the pieces after the first grow to: the second shorter, a few sentences each after that. */
const SECOND_PIECE = 120;
const TARGET_PIECE = 280;

/**
 * Speakable text cut into the pieces spoken one at a time: the first sentence alone, so it starts
 * playing soon, then a shorter piece, since a first sentence can be a single word ("Summary.")
 * that's over before much more is spoken, then a few sentences at a time, each ready before the
 * one before it ends. Flush the current piece at every paragraph boundary.
 */
export function speechPieces(text: string, onParagraphStart?: (index: number) => void): string[] {
  const pieces: string[] = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    const sentences = paragraph
      .split(/\n+|(?<=[.!?…]["')\]]*)\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap(splitLong);
    if (pieces.length && sentences.length) onParagraphStart?.(pieces.length);
    let current = "";
    for (const s of sentences) {
      if (!pieces.length) {
        pieces.push(s);
        continue;
      }
      if (current && current.length + 1 + s.length > (pieces.length === 1 ? SECOND_PIECE : TARGET_PIECE)) {
        pieces.push(current);
        current = s;
      } else current = current ? `${current} ${s}` : s;
    }
    if (current) pieces.push(current);
  }
  return pieces;
}

/** A sentence longer than MAX_PIECE, cut at commas (or else spaces) into pieces no longer than that. */
function splitLong(sentence: string): string[] {
  const pieces: string[] = [];
  let rest = sentence;
  while (rest.length > MAX_PIECE) {
    const head = rest.slice(0, MAX_PIECE);
    const at = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "));
    const cut = at > MAX_PIECE / 3 ? at + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : MAX_PIECE;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}
