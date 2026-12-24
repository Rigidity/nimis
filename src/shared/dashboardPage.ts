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
  /** Whether it was idle when this was read: until it is, there's no telling how its last turn ended. */
  idle: boolean;
  /** Its last turn was stopped, or cut off as Nimis quit, rather than finished. */
  stopped: boolean;
  /** The threads told when it finishes, the oldest watch first. None when it last answered the user, who then reads it themselves. */
  heardBy: string[];
}

/** The last thing a thread said, or why it ended without saying anything more. */
export interface LatestReply {
  at: number;
  /** Markdown, unless it's an error. */
  text: string;
  error?: true;
}
