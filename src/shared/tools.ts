import { BROWSER_TOOL_PREFIX } from "./types";

/** A tool's name as nimis shows it: "Bash", "Browser · click", "github · get_issue". */
export function toolLabel(name: string): string {
  // nimis's own browser tools: "Browser · click".
  if (name.startsWith(BROWSER_TOOL_PREFIX)) return `Browser · ${name.slice(BROWSER_TOOL_PREFIX.length).replaceAll("_", " ")}`;
  if (name.startsWith("mcp__")) return name.split("__").slice(1).join(" · ");
  return name;
}

/** One-line summary of a tool call's input, e.g. the command for Bash or the path for Edit. */
export function toolSummary(input: unknown): string {
  return toolSubject(input).split("\n")[0]!;
}

/** What a tool call acts on, whole: the command for Bash, the path for Edit, and so on. toolSummary is its first line. */
export function toolSubject(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? browserSummary(i);
  return typeof pick === "string" ? pick : "";
}

/** What a browser tool call acts on: the element, the text typed, the key or the script. */
function browserSummary(i: Record<string, unknown>): string | undefined {
  const target = i.ref ?? i.selector ?? (typeof i.x === "number" ? `(${i.x}, ${i.y})` : undefined);
  const parts = [i.action, i.text !== undefined ? JSON.stringify(i.text) : undefined, i.key, i.expression, target].filter((p) => typeof p === "string");
  return parts.length ? parts.join(" → ") : undefined;
}
