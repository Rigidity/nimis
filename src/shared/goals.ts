import type { ProviderId } from "./providers";
import { leastPermissive, type PermissionMode } from "./types";

// Access comes from the user’s start form, command or standing grant. Never part of a proposal.
export const PUBLISHING = ["local", "push", "pr", "deliver"] as const;
export type Publishing = typeof PUBLISHING[number];
export const publishingLabels: Record<Publishing, string> = {
  local: "Local only",
  push: "Push worker branch only",
  pr: "Push and open or update a PR",
  deliver: "Hands-free PR through merge",
};
export interface GoalAccess {
  permissionMode: PermissionMode;
  publishing: Publishing;
  /** Pinned by direct commands and hands-free delivery. */
  target?: string;
}

export const legacyAccess: GoalAccess = { permissionMode: "default", publishing: "local" };

export function workerCeiling(userDefault: PermissionMode, assistant: PermissionMode, prior?: AssistantGoal) {
  const limit = leastPermissive(userDefault, assistant);
  return prior ? leastPermissive(limit, prior.access.permissionMode) : limit;
}

export const GOAL_MAX = { slots: 6, limit: 50, minutes: 120 } as const;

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

export interface GoalPolicy extends GoalAccess, Pick<GoalInput, "projectId" | "slots" | "limit" | "minutes"> {
  assistantId: string;
  provider: ProviderId;
  projectAgents: boolean;
}

export interface GoalGrant {
  retryRevoke?: boolean;
  revision: string;
  policy: GoalPolicy | null;
}

export interface GoalJob {
  /** Issue number for backlogs, stable one-based task position otherwise. */
  issue: number;
  state: "waiting" | "excluded" | "claimed" | "working" | "decision" | "review" | "verified" | "blocked";
  bead?: {
    id: string;
    /** Unique per reservation, saved before any external write. */
    actor: string;
    claimDigest?: string;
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
  /** Project thread that consumed the direct command, if distinct from the assistant. */
  requestedBy?: string;
  /** Revoking this standing grant stops its assignments and prevents resume. */
  grantRevision?: string;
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
