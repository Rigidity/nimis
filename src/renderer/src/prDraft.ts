// What's being put together for a thread from each of its PRs: the selected comments and checks, and a
// note. Kept outside the Changes panel, which closes when the user goes to the chat, even while it's
// being sent.

export interface PrDraft {
  /** Threads and remarks by GitHub's id, checks by checkKey. */
  selected: ReadonlySet<string>;
  note: string;
  busy: boolean;
}

const NONE: PrDraft = { selected: new Set(), note: "", busy: false };
const drafts = new Map<string, PrDraft>();
const listeners = new Set<() => void>();

export function subscribePrDrafts(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const prDraft = (key: string) => drafts.get(key) ?? NONE;

export function updatePrDraft(key: string, change: Partial<PrDraft>) {
  const next = { ...prDraft(key), ...change };
  if (next.selected.size || next.note || next.busy) drafts.set(key, next);
  else drafts.delete(key);
  for (const listener of listeners) listener();
}

export function pick(key: string, ids: Iterable<string>, on: boolean) {
  const selected = new Set(prDraft(key).selected);
  for (const id of ids) if (on) selected.add(id); else selected.delete(id);
  updatePrDraft(key, { selected });
}

/** Clears the draft once it's sent, and keeps it if that fails. */
export async function sendPrDraft(key: string, send: (note: string) => Promise<unknown>): Promise<void> {
  updatePrDraft(key, { busy: true });
  try {
    await send(prDraft(key).note);
    updatePrDraft(key, NONE);
  } catch (e) {
    updatePrDraft(key, { busy: false });
    throw e;
  }
}
