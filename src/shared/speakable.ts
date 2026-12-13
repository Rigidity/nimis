import type { Heading, Nodes, Paragraph, PhrasingContent, Table, TableRow } from "mdast";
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
  const blocks: (string | Heading | Paragraph | Table)[] = [];

  function visit(node: Nodes): void {
    switch (node.type) {
      case "heading":
      case "paragraph":
      case "table":
        blocks.push(node);
        break;
      case "definition":
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
        break;
      case "html":
        blocks.push(htmlText(parseFragment(node.value)));
        break;
      case "code": {
        const lines = node.value ? node.value.split(/\r\n?|\n/).length : 0;
        blocks.push(lines === 1 ? "A line of code." : `A code block, ${lines} lines.`);
        break;
      }
      default:
        if ("children" in node) node.children.forEach(visit);
    }
  }

  visit(root);
  return blocks
    .flatMap((block) => {
      if (typeof block === "string") return block;
      return block.type === "table" ? tableRows(block, definitions) : inline(block.children, definitions);
    })
    .map((text) => sentence(text.replace(/\s+/g, " ")))
    .filter(Boolean)
    .join("\n\n");
}

// Keep every nonempty row as a separate, skippable paragraph. Read each value with its own
// column heading so empty cells never shift a comparison and long tables need no column recap.
function tableRows(table: Table, definitions: ReadonlyMap<string, string>): string[] {
  // Paths can be the only difference between rows, or between Before and After.
  const cells = (row: TableRow) => row.children.map((cell) => inline(cell.children, definitions, "table").trim());
  const [header, ...rows] = table.children;
  const headings = cells(header);
  const spoken: string[] = [];
  for (const [index, row] of rows.entries()) {
    const values = cells(row);
    if (!values.some(Boolean)) continue;
    const parts = values[0] ? [] : [`Row ${index + 1}`];
    for (const [column, value] of values.entries()) {
      if (!value) continue;
      const heading = headings[column] || (column ? `column ${column + 1}` : "");
      parts.push(tableField(heading, value, column === 0));
    }
    spoken.push(parts.map((part, i) => i === parts.length - 1 || /[.,;:!?…]$/.test(part) ? part : part + ",").join(" "));
  }
  if (spoken.length) return spoken;
  const labels = headings.filter(Boolean).join(", ");
  return [labels ? `No entries for ${labels}` : "Empty table"];
}

function tableField(heading: string, value: string, first: boolean): string {
  // Say what standalone symbols show without inferring a specific workflow state.
  if (/^[✅✔✓]\uFE0F?$/.test(value)) value = "check mark";
  if (/^[❌✗✘]\uFE0F?$/.test(value)) value = "cross mark";
  if (/^[-–—]$/.test(value)) value = "not specified";
  if (/^(PR|pull request)$/i.test(heading)) {
    return /^pull request\b/i.test(value) ? value : `pull request ${value.replace(/^#(?=\d)/, "")}`;
  }
  // The subject and its status usually stand on their own. Keep comparison labels like Before and After.
  if (first && /^(area|task|item|name|file|metric|group|project|component|feature|subject|option|work)$/i.test(heading)) return value;
  if (!heading || (!first && /^status$/i.test(heading))) return value;
  return `${heading} ${value}`;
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
function inline(nodes: PhrasingContent[], definitions: ReadonlyMap<string, string>, context: "prose" | "table" = "prose"): string {
  const paths = (text: string) => context === "table" ? text : shortenPaths(text);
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
        prose += paths(node.value.replace(/(?<![\w.-])github\.com\/[^\s)]+/gi, (token) => {
          const url = token.replace(/[.,;:!?]+$/, "");
          const pull = githubPull(url);
          return pull ? `pull request ${pull}${token.slice(url.length)}` : token;
        }));
        break;
      case "inlineCode":
        flush();
        // Shorten standalone paths, never fragments of expressions, URLs or globs.
        result += /^[\w.@~/-]+(?::\d+(?::\d+)?)?$/.test(node.value) ? paths(node.value) : node.value;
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
