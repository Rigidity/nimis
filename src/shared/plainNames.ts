/** UTF-16 positions in the original message, so the composer and history keep the exact text. */
export interface MessageText {
  text: string;
  plainNames?: number[];
}

export const namePrefix = /\$(?=[\w:-])/g;

export function plainNames(text: string): number[] {
  return Array.from(text.matchAll(namePrefix), m => m.index);
}

/** Strings are quoted text. The user's words carry any names already marked in the draft. */
export function joinMessage(parts: (string | MessageText)[], separator = "\n\n"): MessageText {
  let text = "";
  const names: number[] = [];
  for (const part of parts) {
    const value = typeof part === "string" ? part : part.text;
    if (!value) continue;
    if (text) text += separator;
    for (const pos of typeof part === "string" ? plainNames(part) : part.plainNames ?? []) names.push(text.length + pos);
    text += value;
  }
  return names.length ? { text, plainNames: names } : { text };
}

/** Keep the marks on unchanged text when editing a draft, role or queued message. */
export function editedNames(before: MessageText, text: string): number[] {
  const names = before.plainNames;
  if (!names?.length || !text.includes("$")) return [];
  if (text === before.text) return names;
  // Match whole names, including repeats. An extra copy the user types stays theirs.
  const counts = new Map<string, number>();
  const marked = new Set(names);
  const tokens = /\$[\w:-]+/g;
  for (const m of before.text.matchAll(tokens)) {
    if (marked.has(m.index)) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
  }
  const kept: number[] = [];
  for (const m of text.matchAll(tokens)) {
    const left = counts.get(m[0]);
    if (!left) continue;
    kept.push(m.index);
    counts.set(m[0], left - 1);
  }
  return kept;
}
