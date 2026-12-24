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
