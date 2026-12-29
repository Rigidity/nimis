import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import type { Nodes as HtmlNodes } from "hast";
import type { Nodes } from "mdast";
import { takeCalloutMarker } from "@shared/callouts";
import { localImageSource, localLinkPath } from "@shared/localLink";
import { parseReply } from "@shared/speakable";
import { defaultRehypePlugins, defaultRemarkPlugins, parseMarkdownIntoBlocks, type StreamdownProps } from "streamdown";

type PluggableList = NonNullable<StreamdownProps["rehypePlugins"]>;
type Pluggable = PluggableList[number];

/**
 * A `[plugin, options]` entry as a plugin with its options already applied. Streamdown keys its
 * parser cache by JSON-serializing every plugin's options, and does that again for every markdown
 * block it renders, since each block passes a fresh props object. With the default sanitize schema
 * that came to about a quarter of a second when opening a long thread. A bare function only costs
 * an id lookup. Bare plugins are returned as they are, because Streamdown finds some of its own by
 * identity to swap them.
 */
export function bindOptions(entry: Pluggable): Pluggable {
  if (!Array.isArray(entry)) return entry;
  const [plugin, ...options] = entry;
  if (typeof plugin !== "function") return entry;
  return function (this: unknown) {
    return (plugin as (...args: unknown[]) => unknown).apply(this, options);
  } as Pluggable;
}

// Pass Markdown file URLs through the sanitizer as inert fragments.
const LOCAL_FRAGMENT = "#nimis-local=";

function localLinks() {
  function walk(node: Nodes): void {
    if ((node.type === "link" || node.type === "image" || node.type === "definition") && localLinkPath(node.url)) node.url = LOCAL_FRAGMENT + encodeURIComponent(node.url);
    if ("children" in node) node.children.forEach(walk);
  }
  return walk;
}

export function localLinkTarget(href?: string) {
  if (!href?.startsWith(LOCAL_FRAGMENT)) return null;
  try {
    const url = decodeURIComponent(href.slice(LOCAL_FRAGMENT.length));
    const path = localLinkPath(url);
    return path ? { url, path } : null;
  } catch {
    return null;
  }
}

// After sanitizing, before harden normalizes or rejects relative URLs, replace local
// images, and any at an address that never loads, with inert nodes. Only the chat renderer turns these into checked IPC reads.
function localImages() {
  function walk(node: HtmlNodes): void {
    if (node.type === "element" && node.tagName === "img") {
      const src = String(node.properties.src ?? "");
      const path = localLinkTarget(src)?.url ?? src;
      // Streamdown's stand-in while the address is still being written.
      if (!/^https:/i.test(src) && src !== "streamdown:incomplete-image") {
        node.tagName = "nimis-image";
        // Without a path when it's no address Nimis can show, for the renderer to say so.
        node.properties = { path: localImageSource(path) ? path : undefined, alt: node.properties.alt };
      }
    }
    if ("children" in node) node.children.forEach(walk);
  }
  return walk;
}

// Marks callouts for the chat renderer. After sanitizing, which would drop the element.
function callouts() {
  function walk(node: HtmlNodes): void {
    if (node.type === "element" && node.tagName === "blockquote") {
      const first = node.children.find((child) => child.type === "element");
      const kind = first?.tagName === "p" && takeCalloutMarker(first.children);
      if (kind) {
        node.tagName = "nimis-callout";
        node.properties = { kind };
        if (!first.children.length) node.children = node.children.filter((child) => child !== first);
      }
    }
    if ("children" in node) node.children.forEach(walk);
  }
  return walk;
}

export const REHYPE_PLUGINS: PluggableList = Object.values(defaultRehypePlugins).flatMap((plugin) =>
  plugin === defaultRehypePlugins.harden ? [localImages, callouts, bindOptions(plugin)] : [bindOptions(plugin)],
);
export const REMARK_PLUGINS: PluggableList = [...Object.values(defaultRemarkPlugins).map(bindOptions), localLinks];

// Run the chat's Markdown plugins without mounting components or loading any URLs.
const processor = unified().use(remarkParse).use(REMARK_PLUGINS)
  .use(remarkRehype, { allowDangerousHtml: true }).use(REHYPE_PLUGINS);

export function parseChatBlock(block: string) {
  return processor.runSync(processor.parse(block));
}

// Only 1. can interrupt a CommonMark paragraph. Agents often continue numbering
// below a bold section label. Insert the missing blank before Streamdown splits
// blocks, since it can otherwise separate nested items from their parent.
export function parseChatBlocks(markdown: string) {
  if (!/^(?:\*\*|__)[^\n]+\n(?!1\.)[1-9]\d{0,2}\. +\S/m.test(markdown)) return parseMarkdownIntoBlocks(markdown);

  const lines = markdown.split(/\r\n?|\n/);
  // Only top-level paragraphs, never code, quotes or existing lists.
  for (const node of parseReply(markdown).children) {
    if (node.type !== "paragraph") continue;
    const [label] = node.children;
    if (label?.type !== "strong" || !label.position || label.position.start.line !== label.position.end.line) continue;
    const index = label.position.end.line;
    const end = label.position.end.column - 1;
    const suffix = lines[index - 1].slice(end);
    if (suffix.trim() && !(suffix === "\\" && node.children[1]?.type === "break")) continue;

    // Exclude years and require either a bold item or consecutive markers.
    const start = /^([1-9]\d{0,2})\. +(?=\S)/.exec(lines[index] ?? "");
    if (!start || start[1] === "1") continue;
    const bold = node.children.some(({ type, position }) =>
      type === "strong" && position?.start.line === index + 1 && position.start.column === start[0].length + 1,
    );
    if (bold || lines[index + 1]?.startsWith(`${Number(start[1]) + 1}. `)) {
      lines[index - 1] = lines[index - 1].slice(0, end) + "\n";
    }
  }
  return parseMarkdownIntoBlocks(lines.join("\n"));
}
