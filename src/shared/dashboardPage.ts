/** What the dashboard needs that the window can't work out from its threads. */
export interface DashboardLive {
  /** When the user last looked before this visit. */
  since: number;
  /** What the window doesn't know about each open thread, by its id. */
  open: Record<string, OpenThread>;
  /** When each PR a thread worked on was seen merged, for those since `since`, by prIdentity. */
  merged: Record<string, number>;
}

export interface OpenThread {
  /** Whether its last turn was stopped, or cut off as Nimis quit, rather than finished. Null when it wasn't idle as this was read: how it ends isn't known yet. */
  stopped: boolean | null;
  /** The threads that watch for it to finish, the oldest watch first. */
  coordinators: string[];
  /** Those of them that hear about it now. None when it last answered the user, who then reads it themselves. */
  heardBy: string[];
}

/** The last thing a thread said, and why it was cut off if it was. */
export interface LatestReply {
  at: number;
  /** Markdown. Empty when it was cut off before it said anything. */
  text: string;
  error?: string;
  /** Questions Codex asked along with it, without waiting for an answer. */
  optional?: { title: string; options?: string[] | null }[];
}

/** What the user saw before sending a follow-up. Reading a report leaves updatedAt alone. */
export function followUpVersion(thread: import("./types").Thread): string {
  return JSON.stringify([thread.id, thread.updatedAt, thread.status, thread.activityAt, thread.settledAt, thread.snoozedUntil,
    thread.provider, thread.model, thread.effort, thread.permissionMode,
    thread.links.filter(l => l.kind === "github-pr" && l.role === "implementing")
      .map(l => [l.id, l.ref, l.state, l.pr?.head, l.pr?.checks, l.pr?.review, l.pr?.unresolved, l.pr?.conflicts, l.conflictGivenUp])]);
}

export interface DashboardFollowUp {
  version: string;
  /** A result, including one from before choices. Otherwise this is a follow-up to a stopped thread. */
  outcome?: { id: string; revision: number; choice?: string };
  text: string;
}
