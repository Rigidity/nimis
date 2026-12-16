import { isCompactCommand, type ProviderCommand, type ProviderId } from "@shared/types";

export function commandToken(text: string, cursor: number) {
  if (text[cursor] && !/\s/.test(text[cursor])) return null;
  const match = /(?:^|\s)([/$])([\w.:-]*)$/.exec(text.slice(0, cursor));
  if (!match) return null;
  const start = cursor - match[2].length - 1;
  return { start, end: cursor, skillsOnly: match[1] === "$", query: match[2].toLowerCase() };
}

export interface Choice {
  label: string;
  description: string;
  stackDescription?: boolean;
  action?: "model" | "clear";
  model?: string;
}

/** A catalog refresh can reorder or remove a highlighted model before Enter. */
export function choiceIndex(rows: Choice[], selection: number | string) {
  return typeof selection === "string" ? rows.findIndex(row => row.model === selection) : Math.min(selection, rows.length - 1);
}

export function commandChoices(token: NonNullable<ReturnType<typeof commandToken>>, commands: ProviderCommand[],
  options: { compact: boolean; clear: boolean; standalone: boolean; codex: boolean }): Choice[] {
  const rows: Choice[] = [];
  const native = token.start === 0 && options.standalone && !token.skillsOnly;
  if (!token.skillsOnly) rows.push({ label: "/model", action: "model", description: "Choose a model" });
  if (native && options.compact) rows.push({ label: "/compact", description: options.codex ? "Summarize this conversation · no arguments" : "Summarize this conversation · optional focus instructions" });
  if (native && options.clear) rows.push({ label: "/clear", action: "clear", description: "Start a new assistant session…" });
  const seen = new Set(["model", "clear", "compact", "goal", "permissions", "exit", "resume"]);
  for (const { name, description, argumentHint, skill } of commands) {
    if ((!skill && !native) || !/^[\w-][\w.:-]*$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    rows.push({
      label: (skill ? "$" : "/") + name,
      description: [description, argumentHint].filter(Boolean).join(" · "),
      // Claude lists skills as slash commands. Only /context is a built-in in its catalog.
      stackDescription: skill || name !== "context",
    });
  }
  const score = (row: Choice) => {
    const name = row.label.slice(1).toLowerCase();
    if (name === token.query) return 0;
    if (name.startsWith(token.query)) return 1;
    if (name.includes(token.query)) return 2;
    return row.description.toLowerCase().includes(token.query) ? 3 : 4;
  };
  return rows.filter(row => score(row) < 4).sort((a, b) => score(a) - score(b));
}

/** Check again on send, including the touch send button and restored drafts. */
export function checkCommand(text: string, provider: ProviderId, session: boolean, files: boolean) {
  const trimmed = text.trim();
  if (/^\/(model|clear)(?:\s|$)/.test(trimmed)) {
    throw new Error("Select the command in the / menu. New sessions are available only for an idle assistant.");
  }
  if (!isCompactCommand(trimmed)) return;
  if (!session) throw new Error("Start the conversation before compacting it.");
  if (files) throw new Error("Remove attachments before compacting.");
  if (provider === "codex" && trimmed !== "/compact") throw new Error("Codex takes /compact without instructions. Send your instructions separately.");
}
