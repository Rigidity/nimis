export const categories = ["Projects", "Decisions", "Commitments", "Holds"] as const;
export interface Note {
  category: typeof categories[number];
  projectId: string | null;
  threadId: string | null;
  text: string;
  when: string;
  /** First UTC day excluded from recall. Independent of any conflict hold. */
  expiresOn?: string;
  why: string;
}
export interface MemoryEntry {
  id: string;
  note: Note | null;
  source?: { path: string; text?: string; overridden: boolean; changed: boolean };
}
export interface MemoryOwner {
  assistantId: string;
  primaryThreadId: string;
  handoff: number;
}

export interface ReplyMemory {
  suppliedAt: number;
  partial: boolean;
  inspectionPartial: boolean;
  entries: { source: string; text: string; date?: string; why?: string }[];
}

export interface Memory {
  owner: MemoryOwner;
  version: string;
  automaticSaving: boolean;
  entries: MemoryEntry[];
  expanded?: boolean;
  skipped: boolean;
}
export type MemoryChange = { expectedOwner?: MemoryOwner } & (
  | { action: "expiry"; id: string; expiresOn: string | null }
  | { action: "automaticSaving"; enabled: boolean }
  | { action: "autosave"; id: string; note: Note; expectedOwner: MemoryOwner }
  | { action: "save"; id: string | null; note: Note }
  | { action: "delete" | "restore"; id: string }
);

export function sameOwner(a: MemoryOwner, b: MemoryOwner) {
  return a.assistantId === b.assistantId && a.primaryThreadId === b.primaryThreadId && a.handoff === b.handoff;
}

export function expired(note: Note, now = Date.now()) {
  return !!note.expiresOn && now >= Date.parse(note.expiresOn);
}
