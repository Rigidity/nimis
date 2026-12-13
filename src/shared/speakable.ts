// Read aloud's text: a reply's markdown made into what's worth hearing, and cut into the pieces the
// speech model speaks one at a time. Shared: the voice shortcut (Backend.askAssistant) answers with it too.

/**
 * A reply's markdown as plain text to listen to: code blocks and tables are named rather than read
 * out symbol by symbol, links read as their text (a bare address as its site), file paths as the
 * file's name, and markdown's markup goes. Each heading, list item and paragraph ends a sentence, so
 * the voice pauses there.
 */
export function speakableText(markdown: string): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) out.push(sentence(paragraph.join(" ")));
    paragraph = [];
  };
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      endParagraph();
      const close = new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      let count = 0;
      while (i + 1 < lines.length && !close.test(lines[i + 1]!)) {
        i++;
        count++;
      }
      i++; // The closing fence, if there is one.
      out.push(count === 1 ? "A line of code." : `A code block, ${count} lines.`);
      continue;
    }
    if (/^\s*\|/.test(line)) {
      endParagraph();
      let rows = 0;
      for (; i < lines.length && /^\s*\|/.test(lines[i]!); i++) if (!/^\s*\|?[\s|:-]+\|?\s*$/.test(lines[i]!)) rows++;
      i--;
      // The header row names the columns; the rest are the table's rows.
      out.push(rows - 1 === 1 ? "A table with one row." : `A table with ${Math.max(0, rows - 1)} rows.`);
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      continue;
    }
    // A horizontal rule.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      endParagraph();
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (heading || item) {
      endParagraph();
      const text = inline((heading ?? item)![1]!);
      if (text) out.push(sentence(text));
      continue;
    }
    const text = inline(line.replace(/^\s*(>\s*)+/, ""));
    if (text) paragraph.push(text);
  }
  endParagraph();
  return out.filter(Boolean).join("\n");
}

/** One line's markup made plain. */
function inline(text: string): string {
  return (
    text
      // A bare address as the site it's on, before tags go: <https://…> is one too.
      .replace(/<?\bhttps?:\/\/([^\s/>]+?)(?:[/?#][^\s>]*?)?(?=[.,;:!?)]*(?:\s|>|$))>?/g, (_, host: string) => `a link to ${host.replace(/^www\./, "")}`)
      // HTML tags and comments.
      .replace(/<!--.*?-->/g, "")
      .replace(/<\/?[a-zA-Z][^>]*>/g, "")
      // Images say what they show; links say their text.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // Code spans read as what's in them.
      .replace(/`+([^`]+?)`+/g, "$1")
      .replace(/\S+/g, shortenPaths)
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, "$1$2")
      .replace(/(^|\W)_(?!\s)(.+?)_(?!\w)/g, "$1$2")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/\s*(?:→|->|=>)\s*/g, " to ")
      .replace(/\s+/g, " ")
      .trim()
  );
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
 * one before it ends.
 */
export function speechPieces(text: string): string[] {
  const sentences = text
    .split(/\n+|(?<=[.!?…]["')\]]*)\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap(splitLong);
  const pieces: string[] = [];
  let current = "";
  for (const s of sentences) {
    if (!pieces.length && !current) {
      pieces.push(s);
      continue;
    }
    if (current && current.length + 1 + s.length > (pieces.length === 1 ? SECOND_PIECE : TARGET_PIECE)) {
      pieces.push(current);
      current = s;
    } else current = current ? `${current} ${s}` : s;
  }
  if (current) pieces.push(current);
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
