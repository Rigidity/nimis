import type { ProviderId } from "./providers";

export interface GoalInput {
  projectId: string;
  repo: string;
  scope: string;
  issues: number[];
  exclude: number[];
  slots: number;
  limit: number;
  minutes: number;
  native: boolean;
}

export interface GoalJob {
  issue: number;
  state: "waiting" | "excluded" | "claimed" | "working" | "decision" | "review" | "verified" | "blocked";
  threadId?: string;
  startedAt?: number;
  detail?: string;
  engine?: string;
}

export interface AssistantGoal extends GoalInput {
  id: string;
  owner: string;
  provider: ProviderId;
  model: string | null;
  state: "active" | "paused" | "cancelled" | "exhausted";
  reason: string;
  jobs: GoalJob[];
}

export type GoalAction = "pause" | "resume" | "cancel" | "verify";
