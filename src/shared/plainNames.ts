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
  // Keep identical names on either side of the edit distinct. Match names inside a larger
  // replacement by spelling, including when a line was moved or punctuation changed.
  const old = before.text;
  let start = 0, end = 0;
  while (start < old.length && old[start] === text[start]) start++;
  while (end < old.length - start && end < text.length - start && old.at(-1 - end) === text.at(-1 - end)) end++;
  const tokens = (value: string) => Array.from(value.matchAll(/\$[\w:-]+/g), m => ({ pos: m.index, name: m[0].replace(/:+$/, "") }));
  const next = tokens(text);
  const byPosition = new Map(next.map(m => [m.pos, m.name]));
  const marked = new Set(names);
  const unchanged = new Map<number, boolean>();
  const moved = new Map<string, number>();
  for (const { pos, name } of tokens(old)) {
    const at = pos + name.length <= start ? pos : pos >= old.length - end ? pos + text.length - old.length : -1;
    if (byPosition.get(at) === name) unchanged.set(at, marked.has(pos));
    else if (marked.has(pos)) moved.set(name, (moved.get(name) ?? 0) + 1);
  }
  const kept: number[] = [];
  for (const { pos, name } of next) {
    const left = moved.get(name) ?? 0;
    if (unchanged.get(pos) ?? left > 0) {
      kept.push(pos);
      if (!unchanged.has(pos)) moved.set(name, left - 1);
    }
  }
  return kept;
}
