export const categories = ["Projects", "Decisions", "Commitments", "Holds"] as const;
export interface Note {
  category: typeof categories[number];
  projectId: string | null;
  threadId: string | null;
  text: string;
  when: string;
  why: string;
}
export interface MemoryEntry {
  id: string;
  note: Note | null;
  source?: { path: string; text?: string; overridden: boolean; changed: boolean };
}
export interface Memory {
  version: string;
  entries: MemoryEntry[];
  skipped: boolean;
}
export type MemoryChange =
  | { action: "save"; id: string | null; note: Note }
  | { action: "delete" | "restore"; id: string };
