export interface BuildRow {
  slotId: string;
  threadId: string;
  title: string;
  project: string;
  label: string;
  resource?: string;
  since: string;
  boostedUntil?: number;
  position?: number;
  reason?: string;
  priority?: string;
  paused?: boolean;
  commands?: { toolId: string; command: string; output?: string; taskId?: string }[];
}

export interface BuildQueue {
  limit: number | null;
  draining: boolean;
  held: BuildRow[];
  waiting: BuildRow[];
}

export type BuildAction =
  | { action: "capacity"; limit: number }
  | { action: "drain"; enabled: boolean }
  | { action: "next" | "withdraw" | "release"; slotId: string }
  | { action: "pause" | "boost"; slotId: string; enabled: boolean }
  | { action: "move"; slotId: string; target: string }
  | { action: "stop"; slotId: string; taskId: string; toolId: string };
