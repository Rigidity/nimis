import type { Nodes, PhrasingContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { GITHUB_URL_TARGET } from "./links";

/** Parse the complete reply before either the voice shortcut or Read aloud splits it for speech. */
export function speakableText(markdown: string): string {
  const root = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  // A reference link may precede its definition. Collect blocks before rendering their labels.
  const definitions = new Map<string, string>();
  const paragraphs: (string | PhrasingContent[])[] = [];

  function visit(node: Nodes): void {
    switch (node.type) {
      case "heading":
      case "paragraph":
        paragraphs.push(node.children);
        break;
      case "definition":
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
        break;
      case "html":
        paragraphs.push(htmlText(parseFragment(node.value)));
        break;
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
  return paragraphs
    .map((block) => sentence((typeof block === "string" ? block : inline(block, definitions)).replace(/\s+/g, " ")))
    .filter(Boolean)
    .join("\n\n");
}

function hidden(element: DefaultTreeAdapterTypes.Element): boolean {
  return ["script", "style", "template", "head"].includes(element.tagName) || element.attrs.some((attr) => attr.name === "hidden");
}

// HTML blocks are leaves in Markdown. Parse them as inert fragments in both hosts.
function htmlText(node: DefaultTreeAdapterTypes.Node): string {
  if ("value" in node) return node.value;
  if (!("childNodes" in node)) return "";
  if ("tagName" in node) {
    if (hidden(node)) return "";
    if (node.tagName === "img") return node.attrs.find((attr) => attr.name === "alt")?.value ?? "";
  }
  return node.childNodes.map(htmlText).join(" ");
}

// Join prose across formatting boundaries (PR **#42**), keeping code out of pronunciation rules.
function inline(nodes: PhrasingContent[], definitions: ReadonlyMap<string, string>): string {
  let result = "";
  let prose = "";
  function flush() {
    result += prose
      .replace(/\b(?:PR|pull request)\s+(?=pull request \d+\b)/gi, "")
      .replace(/\b(?:PR|pull request)\s*#\s*(\d+)\b/gi, "pull request $1")
      .replace(/\bPR\s+(\d+)\b/g, "pull request $1")
      .replace(/\s*(?:→|->|=>)\s*/g, " to ");
    prose = "";
  }

  // Inline opening and closing tags are separate nodes, with ordinary Markdown in between.
  let omitted: { tag: string; depth: number } | undefined;
  function visit(node: PhrasingContent): void {
    if (node.type === "html") {
      if (omitted) {
        const tag = /^<(\/?)([\w-]+)/.exec(node.value);
        if (tag?.[2].toLowerCase() === omitted.tag) {
          omitted.depth += tag[1] ? -1 : 1;
          if (!omitted.depth) omitted = undefined;
        }
        return;
      }
      const element = parseFragment(node.value).childNodes[0];
      if (!element || !("tagName" in element)) return;
      if (hidden(element)) {
        if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(element.tagName)) {
          omitted = { tag: element.tagName, depth: 1 };
        }
      } else if (element.tagName === "br") prose += " ";
      else if (element.tagName === "img") prose += htmlText(element);
      return;
    }
    if (omitted) return;
    switch (node.type) {
      case "text":
        // GFM leaves addresses without a scheme or www prefix as plain text.
        prose += shortenPaths(node.value.replace(/(?<![\w.-])github\.com\/[^\s)]+/gi, (token) => {
          const url = token.replace(/[.,;:!?]+$/, "");
          const pull = githubPull(url);
          return pull ? `pull request ${pull}${token.slice(url.length)}` : token;
        }));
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
          const url = node.type === "link" ? node.url : definitions.get(node.identifier);
          if (url && /^#\d+$/.test(child.value) && githubPull(url)) {
            prose += `pull request ${child.value.slice(1)}`;
            break;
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
  const match = GITHUB_URL_TARGET.exec(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  return match?.[3].toLowerCase() === "pull" ? match[4] : undefined;
}

function address(url: string): string {
  const pull = githubPull(url);
  if (pull) return `pull request ${pull}`;
  try {
    const parsed = new URL(/^www\./i.test(url) ? `https://${url}` : url);
    return `a link to ${parsed.hostname.replace(/^www\./i, "")}`;
  } catch {
    return "a link";
  }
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
