import type { Heading, Nodes, Paragraph, PhrasingContent, Root, Table, TableRow } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { CALLOUT_LABELS, takeCalloutMarker } from "./callouts";
import { GITHUB_URL_TARGET } from "./links";

/**
 * What speech knows beyond the reply's own text. Every field is optional: without it, a reply is
 * still spoken, only less naturally ("pull request 42" rather than its title).
 */
export interface SpeechContext {
  /**
   * The title of pull request `number` in `repo` ("owner/name"), or in whichever repository has one
   * by that number when `repo` isn't known (see prTitleLookup); undefined when it isn't known.
   */
  prTitle?: (number: number, repo?: string) => string | undefined;
}

/** A reply's markdown as a syntax tree, GitHub's flavour (tables, autolinks), with callouts named rather than marked, for speech and headlines. */
export function parseReply(markdown: string): Root {
  const root = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  labelCallouts(root);
  return root;
}

/** Starts a callout with its name in place of its marker, in the same sentence, so a brief or headline of it keeps both. */
function labelCallouts(node: Nodes): void {
  if (!("children" in node)) return;
  if (node.type === "blockquote" && node.children[0]?.type === "paragraph") {
    const kind = takeCalloutMarker(node.children[0].children);
    if (kind) {
      if (!node.children[0].children.length && node.children[1]?.type === "paragraph") node.children.shift();
      (node.children[0] as Paragraph).children.unshift({ type: "text", value: `${CALLOUT_LABELS[kind]}: ` });
    }
  }
  node.children.forEach(labelCallouts);
}

/** A reply as speech: the text (see speakableText), cut into the pieces it's spoken in (see speechPieces). */
export interface Speech {
  text: string;
  pieces: string[];
  /** The indexes of the pieces that start a paragraph (after the first), where skipping back stops. */
  paragraphStarts: Set<number>;
}

/**
 * A markdown reply as speech, for anything that speaks it: Read aloud, the voice shortcut, and live
 * voice conversation. Pure and fast (no model), so speaking can start at once.
 */
export function toSpeech(markdown: string, context: SpeechContext = {}): Speech {
  const text = speakableText(markdown, context);
  const paragraphStarts = new Set<number>();
  const pieces = speechPieces(text, (index) => paragraphStarts.add(index));
  return { text, pieces, paragraphStarts };
}

/** The most items of a list read aloud: a longer one is cut short, saying how many more there are. */
const LIST_SPOKEN = 6;
/** The longest list read in full. */
const LIST_MAX = 8;
/** A list this long or longer is introduced with how many items it has. */
const LIST_ANNOUNCE = 4;
/** The most words of a PR title said in place of its number; a longer one keeps only the number. */
const PR_TITLE_WORDS = 12;

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const countWord = (n: number) => NUMBER_WORDS[n] ?? String(n);

/**
 * A markdown reply as plain text to speak: tables row by row, code blocks and long code as what they
 * are, links as their text or site, PRs by number (and title, when `context` knows it), commit hashes
 * and IDs as what they are, paths as file names, long lists cut short. Parse the complete reply.
 */
export function speakableText(markdown: string, context: SpeechContext = {}): string {
  return spokenBlocks(parseReply(markdown), context, false).map(block => block.text).join("\n\n");
}

/** Preserve list nesting so a spoken question can keep its options together. */
export function spokenBlocks(root: Root, context: SpeechContext = {}, fullLists = true) {
  // A reference link may precede its definition. Collect blocks before rendering their labels.
  const definitions = new Map<string, string>();
  type Block = string | Heading | Paragraph | Table;
  const blocks: { value: Block; depth: number }[] = [];
  const add = (value: Block) => blocks.push({ value, depth: listDepth });
  let listDepth = 0;

  function visit(node: Nodes): void {
    switch (node.type) {
      case "list": {
        const items = node.children.length;
        const top = listDepth === 0;
        listDepth++;
        if (top && items >= LIST_ANNOUNCE) add(`${countWord(items).replace(/^\w/, (c) => c.toUpperCase())} items:`);
        const read = !fullLists && top && items > LIST_MAX ? node.children.slice(0, LIST_SPOKEN) : node.children;
        read.forEach(visit);
        listDepth--;
        if (read.length < items) add(`And ${countWord(items - read.length)} more, on screen.`);
        break;
      }
      case "heading":
      case "paragraph":
      case "table":
        add(node);
        break;
      case "definition":
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
        break;
      case "html":
        add(htmlText(parseFragment(node.value)));
        break;
      case "code": {
        const lines = node.value ? node.value.split(/\r\n?|\n/).length : 0;
        add(lines === 1 ? "A line of code." : `A code block, ${lines} lines.`);
        break;
      }
      default:
        if ("children" in node) node.children.forEach(visit);
    }
  }

  visit(root);
  return blocks.flatMap(({ value, depth }) => {
    const rows = typeof value === "string" ? [value] : value.type === "table"
      ? tableRows(value, definitions, context)
      : [inline(value.children, definitions, context)];
    return rows.map(text => sentence(text.replace(EMOJI, "").replace(/\s+/g, " ")))
      .filter(Boolean)
      .map(text => ({ text, depth }));
  });
}

// Keep every nonempty row as a separate, skippable paragraph. Read each value with its own
// column heading so empty cells never shift a comparison and long tables need no column recap.
function tableRows(table: Table, definitions: ReadonlyMap<string, string>, context: SpeechContext): string[] {
  // Paths can be the only difference between rows, or between Before and After.
  const cells = (row: TableRow) => row.children.map((cell) => inline(cell.children, definitions, context, "table").trim());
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
function inline(nodes: PhrasingContent[], definitions: ReadonlyMap<string, string>, context: SpeechContext, where: "prose" | "table" = "prose"): string {
  const paths = (text: string) => where === "table" ? text : shortenPaths(text);
  // A PR named by a URL or link is known to be in its repository; one named only by number isn't.
  // What it's spoken as stands in the text as a placeholder until the rules below have run, so a
  // title's own "#7", hashes and slashes are read as written.
  const spokenPulls: string[] = [];
  const pull = (number: string, repo?: string) => `\uE000${spokenPulls.push(pullRequest(number, repo, context)) - 1}\uE001`;
  let result = "";
  let prose = "";
  // A number said to be in another repository ("#12 in org/other") isn't the linked PR of that number.
  const elsewhere = (text: string, end: number) => /^\s+(?:in|on|of|from|at)\s+[\w.-]+\/[\w.-]+/i.test(text.slice(end));
  const numbered = (n: string, text: string, offset: number, length: number) => elsewhere(text, offset + length) ? `pull request ${n}` : pull(n);
  // Paths are shortened last, so a repository named like a file ("in vercel/next.js") still says where a number is.
  function flush() {
    result += paths(hashes(prose)
      .replace(/\b(?:PR|pull request)\s+(?=\uE000)/gi, "")
      .replace(/\b(?:PR|pull request)\s*#\s*(\d+)\b/gi, (whole, n: string, offset: number, text: string) => numbered(n, text, offset, whole.length))
      .replace(/\bPR\s+(\d+)\b/g, (whole, n: string, offset: number, text: string) => numbered(n, text, offset, whole.length))
      // A bare number is an issue as often as a PR: only one the context knows as a PR is read as one,
      // and never one the text calls an issue or puts in another repository.
      .replace(/(?<![\w&/])#(\d+)\b/g, (whole, n: string, offset: number, text: string) => {
        if (/\b(?:issues?|tickets?|bugs?)\s*$/i.test(text.slice(0, offset)) || elsewhere(text, offset + whole.length)) return whole;
        return context.prTitle?.(Number(n)) ? pull(n) : whole;
      })
      .replace(/\s*(?:→|->|=>)\s*/g, " to ")).replace(/\uE000(\d+)\uE001/g, (_, i: string) => spokenPulls[Number(i)]!);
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
        prose += node.value.replace(/(?<![\w.-])github\.com\/[^\s)]+/gi, (token) => {
          const url = token.replace(/[.,;:!?]+$/, "");
          const target = githubPull(url);
          return target ? `${pull(target.number, target.repo)}${token.slice(url.length)}` : token;
        });
        break;
      case "inlineCode":
        flush();
        result += spokenCode(node.value, paths);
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
            const target = githubPull(child.value);
            prose += target ? pull(target.number, target.repo) : address(child.value);
            break;
          }
          const url = node.type === "link" ? node.url : definitions.get(node.identifier);
          const target = url ? githubPull(url) : undefined;
          if (target && /^#\d+$/.test(child.value)) {
            prose += pull(child.value.slice(1), target.repo);
            break;
          }
          // A number linked to something else (an issue, another tracker) is that, not a linked PR.
          if (url && !target && /#\d/.test(child.value)) {
            flush();
            result += child.value;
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

function githubPull(url: string): { repo: string; number: string } | undefined {
  const match = GITHUB_URL_TARGET.exec(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  return match?.[3].toLowerCase() === "pull" ? { repo: `${match[1]}/${match[2].replace(/\.git$/, "")}`, number: match[4] } : undefined;
}

/**
 * Pull request `number` as spoken: its title after its number when the context knows a short enough
 * one ("pull request 42, Fix the audio,"), else just the number.
 */
function pullRequest(number: string, repo: string | undefined, context: SpeechContext): string {
  const title = context.prTitle?.(Number(number), repo)?.replace(/\s+/g, " ").trim().replace(/[.,;:!?]+$/, "");
  if (!title || title.split(" ").length > PR_TITLE_WORDS) return `pull request ${number}`;
  return `pull request ${number}, ${title},`;
}

/** Emoji and other pictographs, which a voice either skips or names awkwardly ("rocket"). */
const EMOJI = /\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/**
 * A commit hash: 7 to 40 lowercase hex digits with both a digit and a letter, so words and numbers
 * stay, and not a number in scientific notation (1920e10). Not part of something else either: a
 * color (#ff0000ff), a digest (sha256:…), build metadata (+abc1234), a path or an address. Mixed
 * case is an identifier.
 */
const SHA = String.raw`(?<![#:+@/\\.\w-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])(?!\d+e\d+\b)[0-9a-f]{7,40}`;
const SHA_RANGE = new RegExp(String.raw`${SHA}\.{2,3}[0-9a-f]{7,40}\b`, "g");
const SHA_ALONE = new RegExp(String.raw`(\b[Cc]ommits?\s+)?${SHA}\b(?![.:/@-]\w)`, "g");

/**
 * `text` with commit hashes and UUIDs said as what they are: a string of letters and digits means
 * nothing heard, and takes a while to say. "commit 65b8b0c" is just "commit"; a hash elsewhere is "a commit".
 */
function hashes(text: string): string {
  return text
    .replace(UUID, "an ID")
    .replace(SHA_RANGE, "a range of commits")
    .replace(SHA_ALONE, (_, commit: string | undefined) => (commit ? commit.trimEnd() : "a commit"));
}

/**
 * Inline code as spoken: a standalone path shortened (never a fragment of an expression, a URL or a
 * glob), a hash or ID as what it is, a call without its empty parentheses, and anything long or full
 * of symbols as "some code", since it can't be followed by ear.
 */
function spokenCode(code: string, paths: (text: string) => string): string {
  const value = code.trim();
  if (/^[\w.@~/-]+(?::\d+(?::\d+)?)?$/.test(value)) return hashes(paths(value));
  const call = /^([\w.$]+)\(\)$/.exec(value);
  if (call) return call[1];
  const symbols = value.match(/[(){}[\]<>=;|&$\\^`]/g)?.length ?? 0;
  if (value.length > 60 || symbols >= 3) return "some code";
  return hashes(value);
}

/** How a bare address that isn't a PR is said: by its site. */
function address(url: string): string {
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
  // Starting only where a run of path characters starts, so a long run without a slash is passed over at once.
  return text.replace(/(?<![\w.@~/-])(?:~|\.{1,2})?\/?(?:[\w.@-]+\/)+[\w.@-]+(?::\d+(?::\d+)?)?/g, (path) => {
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
  // A PR's title before the end of a sentence, or before other punctuation, leaves a stray comma.
  const trimmed = text.replace(/,(\s*[.,;:!?)])/g, "$1").replace(/,\s*$/, "").trim();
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

/** What speech knows for a reply in `threadId`: the titles of the PRs it's likely to mention. */
export function speechContext(threads: readonly SpeechThread[], threadId: string): SpeechContext {
  return { prTitle: prTitleLookup(speechThreads(threads, threadId)) };
}

/** What speechContext needs of a thread. */
export interface SpeechThread {
  id: string;
  parentId: string | null;
  watchedThreadIds?: string[];
  links: readonly { kind: string; ref: string; title: string | null }[];
}

/**
 * The threads whose linked PRs a reply in `threadId` is likely to talk about: its own, the thread
 * that started it, the ones it started, and the ones it watches (the assistant's workers).
 */
export function speechThreads<T extends { id: string; parentId: string | null; watchedThreadIds?: string[] }>(threads: readonly T[], threadId: string): T[] {
  const self = threads.find((t) => t.id === threadId);
  if (!self) return [];
  const watched = new Set(self.watchedThreadIds ?? []);
  return threads.filter((t) => t.id === threadId || t.id === self.parentId || t.parentId === threadId || watched.has(t.id));
}

/**
 * A SpeechContext.prTitle that knows the PRs linked to `threads`, the ones a reply is likely to talk
 * about. A number alone (no repository) only finds a PR when no other linked PR or issue in another
 * repository has that number, so it never says the wrong PR's title.
 */
export function prTitleLookup(threads: Iterable<{ links: readonly { kind: string; ref: string; title: string | null }[] }>): SpeechContext["prTitle"] {
  const byRef = new Map<string, string>();
  const byNumber = new Map<number, Set<string>>();
  for (const thread of threads) {
    for (const link of thread.links) {
      const match = /^(.+)#(\d+)$/.exec(link.ref);
      if (!match || (link.kind !== "github-pr" && link.kind !== "github-issue")) continue;
      const key = `${match[1].toLowerCase()}#${match[2]}`;
      const repos = byNumber.get(Number(match[2])) ?? new Set();
      repos.add(match[1].toLowerCase());
      byNumber.set(Number(match[2]), repos);
      if (link.kind === "github-pr" && link.title?.trim() && !byRef.has(key)) byRef.set(key, link.title.trim());
    }
  }
  return (number, repo) => {
    if (repo) return byRef.get(`${repo.toLowerCase()}#${number}`);
    const repos = byNumber.get(number);
    return repos?.size === 1 ? byRef.get(`${[...repos][0]}#${number}`) : undefined;
  };
}
