import { BROWSER_TOOL_PREFIX } from "./types";

/**
 * The tool a Codex patch is shown as: one call with one or more files' changes, each
 * `{ path, kind: "add" | "delete" | "update", movePath?, diff }`.
 */
export const PATCH_TOOL = "ApplyPatch";

/** A patch call's diffs, each under a line naming its file and what happens to it; undefined for any other call. */
export function patchText(name: string, input: unknown): string | undefined {
  const changes = (input as { changes?: unknown } | undefined)?.changes;
  if (name !== PATCH_TOOL || !Array.isArray(changes)) return undefined;
  return changes
    .map((c: { path?: unknown; kind?: unknown; movePath?: unknown; diff?: unknown }) => {
      const head = `*** ${c.kind === "add" ? "Add" : c.kind === "delete" ? "Delete" : "Update"} ${String(c.path ?? "")}${typeof c.movePath === "string" ? ` → ${c.movePath}` : ""}`;
      return typeof c.diff === "string" && c.diff ? `${head}\n${c.diff.replace(/\n$/, "")}` : head;
    })
    .join("\n");
}

/** A tool's name as nimis shows it: "Bash", "Browser · click", "github · get_issue". */
export function toolLabel(name: string): string {
  // nimis's own browser tools: "Browser · click".
  if (name.startsWith(BROWSER_TOOL_PREFIX)) return `Browser · ${name.slice(BROWSER_TOOL_PREFIX.length).replaceAll("_", " ")}`;
  if (name.startsWith("mcp__")) {
    const parts = name.split("__").slice(1);
    if (parts[0] === "nimis") parts[0] = "Nimis";
    return parts.join(" · ");
  }
  return name;
}

/** One-line summary of a tool call's input, e.g. the command for Bash or the path for Edit. */
export function toolSummary(input: unknown): string {
  return toolSubject(input).split("\n")[0]!;
}

/** What a tool call acts on, whole: the command for Bash, the path for Edit, and so on. toolSummary is its first line. */
export function toolSubject(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? patchSummary(i) ?? browserSummary(i);
  return typeof pick === "string" ? pick : "";
}

/** The files a patch changes, one per line. */
function patchSummary(i: Record<string, unknown>): string | undefined {
  if (!Array.isArray(i.changes)) return undefined;
  const paths = i.changes.map((c: { path?: unknown }) => c?.path).filter((p): p is string => typeof p === "string");
  return paths.length ? paths.join("\n") : undefined;
}

/** What a browser tool call acts on: the element, the text typed, the key or the script. */
function browserSummary(i: Record<string, unknown>): string | undefined {
  const target = i.ref ?? i.selector ?? (typeof i.x === "number" ? `(${i.x}, ${i.y})` : undefined);
  const parts = [i.action, i.text !== undefined ? JSON.stringify(i.text) : undefined, i.key, i.expression, target].filter((p) => typeof p === "string");
  return parts.length ? parts.join(" → ") : undefined;
}

/** The tools that start a sub-agent: "Agent", called "Task" by older Claude Code versions. */
export function isAgentTool(name: string): boolean {
  return name === "Agent" || name === "Task";
}
