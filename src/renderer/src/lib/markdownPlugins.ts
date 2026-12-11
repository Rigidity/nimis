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

/** Streamdown's default plugins, with their options bound. */
export const REHYPE_PLUGINS: PluggableList = Object.values(defaultRehypePlugins).map(bindOptions);
export const REMARK_PLUGINS: PluggableList = Object.values(defaultRemarkPlugins).map(bindOptions);
