import type { ProviderId } from "./providers";
import { leastPermissive, type PermissionMode } from "./types";

// Only the human start form supplies access. Never part of a proposal.
export const PUBLISHING = ["local", "push", "pr"] as const;
export type Publishing = typeof PUBLISHING[number];
export interface GoalAccess {
  permissionMode: PermissionMode;
  publishing: Publishing;
}

export const legacyAccess: GoalAccess = { permissionMode: "default", publishing: "local" };

export function workerCeiling(userDefault: PermissionMode, assistant: PermissionMode, prior?: AssistantGoal) {
  const limit = leastPermissive(userDefault, assistant);
  return prior ? leastPermissive(limit, prior.access.permissionMode) : limit;
}

export interface GoalInput {
  projectId: string;
  /** Empty for a general goal. Older reports without general are backlogs. */
  repo: string;
  beads?: { ids: string[]; criteria: string };
  general?: { constraints: string; criteria: string; tasks: string[] };
  updates?: boolean;
  scope: string;
  issues: number[];
  exclude: number[];
  slots: number;
  limit: number;
  minutes: number;
  native: boolean;
}

export interface GoalJob {
  /** Issue number for backlogs, stable one-based task position otherwise. */
  issue: number;
  state: "waiting" | "excluded" | "claimed" | "working" | "decision" | "review" | "verified" | "blocked";
  bead?: {
    id: string;
    /** Unique per reservation, saved before any external write. */
    actor: string;
    revision?: string;
    title?: string;
    reviewSeq?: number;
    discoveries?: string[];
  };
  threadId?: string;
  startedAt?: number;
  detail?: string;
  engine?: string;
}

export interface AssistantGoal extends GoalInput {
  access: GoalAccess;
  id: string;
  revision: string;
  owner: string;
  provider: ProviderId;
  model: string | null;
  state: "active" | "paused" | "cancelled" | "exhausted";
  reason: string;
  jobs: GoalJob[];
}

export interface GoalProposal { revision: string; input: GoalInput; changeId?: string }

/** The draft visible when the form opened. Manual edits leave it pending. */
export interface GoalProposalReview { revision: string; confirm: boolean }

export type GoalAction = "pause" | "resume" | "cancel" | "verify";
