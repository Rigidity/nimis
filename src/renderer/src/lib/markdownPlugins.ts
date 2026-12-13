import type { Nodes } from "mdast";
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
