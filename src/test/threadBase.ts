import type { Thread } from "@shared/types";

export function threadBase(dir: string): Omit<Thread, "id" | "status" | "position"> {
  return {
    projectId: "p",
    title: "t",
    titleSource: "user",
    titledAtTurn: 0,
    workspace: "local",
    cwd: dir,
    worktreePath: null,
    branch: null,
    sessionId: "s",
    provider: "claude",
    model: null,
    permissionMode: "auto",
    effort: "medium",
    costUsd: 0,
    error: null,
    createdAt: 0,
    updatedAt: 0,
    settledAt: null,
    cleanupBlocked: null,
    snoozedUntil: null,
    links: [],
    attentionAt: null,
    forkedFrom: null,
    parentId: null,
    autoSettle: null,
    hideFromComputers: null,
    assistant: false,
    headline: null,
  };
}
