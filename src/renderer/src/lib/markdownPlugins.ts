import type { Nodes, Root } from "mdast";
import { localLinkPath } from "@shared/localLink";
import { defaultRehypePlugins, defaultRemarkPlugins, type StreamdownProps } from "streamdown";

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

// Pass Markdown links through Streamdown as inert fragments. Never allow
// file: in the HTML sanitizer or change image sources, HTML or code blocks.
const LOCAL_FRAGMENT = "#nimis-local=";

function localLinks() {
  function walk(node: Nodes): void {
    if ((node.type === "link" || node.type === "definition") && localLinkPath(node.url)) node.url = LOCAL_FRAGMENT + encodeURIComponent(node.url);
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

export const REHYPE_PLUGINS: PluggableList = Object.values(defaultRehypePlugins).map(bindOptions);
export const REMARK_PLUGINS: PluggableList = [...Object.values(defaultRemarkPlugins).map(bindOptions), localLinks];

// Only 1. can interrupt a CommonMark paragraph. Agents often continue numbering
// immediately below a bold section label. Reparse that Streamdown block with a
// blank line so remark still handles indentation, nested items and GFM itself.
const sectionLists: Pluggable = function () {
  return (tree: Root, file: { toString(): string }) => {
    const first = tree.children[0];
    if (first?.type !== "paragraph") return;
    const [label, marker, item] = first.children;
    if (label?.type !== "strong" || label.position?.end.line !== 1 || marker?.type !== "text") return;
    if (!/^ ?\r?\n/.test(marker.value)) return;

    // Exclude years and require either a bold item or consecutive markers.
    const source = file.toString();
    const [, line, next] = source.split(/\r?\n/, 3);
    const start = /^([1-9]\d{0,2})\. +\S/.exec(line ?? "");
    if (!start || start[1] === "1") return;
    const boldItem = item?.type === "strong" && marker.value.trim() === start[1] + ".";
    if (!boldItem && !next?.startsWith(`${Number(start[1]) + 1}. `)) return;
    return this.parse(source.replace("\n", "\n\n"));
  };
};

export const CHAT_REMARK_PLUGINS: PluggableList = [sectionLists, ...REMARK_PLUGINS];
