/** UTF-16 positions in the original message, so the composer and history keep the exact text. */
export interface MessageText {
  text: string;
  plainNames?: number[];
}

export const namePrefix = /\$(?=[\w:-])/g;

export function plainNames(text: string): number[] {
  return Array.from(text.matchAll(namePrefix), m => m.index);
}

/** Keep the positions relative to the same text the receiver stores. */
export function trimMessage({ text, plainNames }: MessageText): MessageText {
  const offset = text.length - text.trimStart().length;
  return { text: text.trim(), ...(plainNames?.length && { plainNames: plainNames.map(pos => pos - offset) }) };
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

/** A colon after the name can be punctuation. */
function nameOf(token: string) {
  let end = token.length;
  while (token[end - 1] === ":") end--;
  return token.slice(0, end);
}

/** A textarea gives us the end of the changed range, even when the same name occurs twice. */
export function editedNames(before: MessageText, text: string, cursor?: number): number[] {
  const { text: old, plainNames: names } = before;
  if (!names?.length || !text.includes("$")) return [];
  if (text === old) return names;
  // Textareas present CRLF as one character. Keep the same occurrences in the normalized text.
  if (cursor !== undefined && old.includes("\r") && !text.includes("\r")) {
    const normalized = old.replace(/\r\n?/g, "\n");
    const original = plainNames(old);
    const marked = new Set(names);
    return editedNames({ text: normalized, plainNames: plainNames(normalized).filter((_, i) => marked.has(original[i])) }, text, cursor);
  }
  const delta = text.length - old.length;
  let start = 0;
  while (start < old.length && old[start] === text[start]) start++;
  if (cursor !== undefined && cursor >= delta && text.slice(cursor) === old.slice(cursor - delta)) {
    const left = Math.min(start, cursor, cursor - delta);
    const token = /\$[\w:-]+/y;
    function at(value: string, pos: number) {
      token.lastIndex = pos;
      return nameOf(token.exec(value)?.[0] ?? "");
    }
    return names.flatMap(pos => {
      if (pos >= cursor - delta) return [pos + delta];
      return pos < left && at(old, pos) === at(text, pos) ? [pos] : [];
    });
  }

  // A single save can include several edits. Match intact lines first, then identical names
  // in order within the remaining text. Count the user's occurrences too.
  function tokens(value: string) {
    let offset = 0;
    return value.split("\n").flatMap(line => {
      const found = Array.from(line.matchAll(/\$[\w:-]+/g), m =>
        ({ pos: offset + m.index, distance: value.length - offset - m.index, name: nameOf(m[0]), line }));
      offset += line.length + 1;
      return found;
    });
  }
  const previous = tokens(old), next = tokens(text);
  const marked = new Set(names);
  const matched = new Set<number>();
  const result = new Map<number, boolean>();
  function match(key: (token: typeof previous[number]) => string | number | undefined) {
    const positions = new Map<string | number, number[]>();
    for (const token of previous) {
      const k = key(token);
      if (k === undefined || matched.has(token.pos)) continue;
      if (!positions.has(k)) positions.set(k, []);
      positions.get(k)!.push(token.pos);
    }
    for (const list of positions.values()) list.reverse();
    for (const token of next) {
      if (result.has(token.pos)) continue;
      const k = key(token);
      const pos = k === undefined ? undefined : positions.get(k)?.pop();
      if (pos === undefined) continue;
      matched.add(pos);
      result.set(token.pos, marked.has(pos));
    }
  }
  match(t => t.line);
  let end = 0;
  while (end < old.length && old.at(-1 - end) === text.at(-1 - end)) end++;
  const prefix = () => match(t => t.pos + t.name.length <= start ? t.pos : undefined);
  const suffix = () => match(t => t.distance <= end ? t.distance : undefined);
  if (end > start) suffix();
  prefix();
  if (end <= start) suffix();
  match(t => t.name);
  return next.filter(t => result.get(t.pos)).map(t => t.pos);
}
