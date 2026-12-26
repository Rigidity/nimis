/**
 * A feature an update removed from someone who was using it, with what the notice says about it (see
 * RemovedNotice). The migration that removes a feature saves one, only where it was in use, under
 * REMOVED_KEY plus the feature's name. It stays until the user dismisses the notice.
 */
export type RemovedFeature = {
  feature: "beads";
  /** The projects it was on for. */
  projects: string[];
  /** The threads linked to a task, by title. */
  links: { thread: string; task: string }[];
} | {
  /** The assistant's updates from GitHub. */
  feature: "github-updates";
  /** The projects they were on for. */
  projects: string[];
  /** Those that hadn't reached the assistant, a line each. */
  waiting: string[];
} | {
  feature: "briefings";
  /** Those saved, now paused, with their project's name. */
  schedules: { name: string; project: string }[];
} | {
  feature: "snippets";
  /** All of them, which are kept nowhere else, with the project's name for one offered only there. */
  snippets: Snippet[];
} | {
  /** Automatic re-reviews posting their findings on the PR. */
  feature: "re-review-posts";
} | {
  /** Choosing how full the assistant's context gets before it hands off, for someone who had chosen less than it is now. */
  feature: "handoff-percent";
  percent: number;
};

/** A saved message the user could insert into a reply. */
export type Snippet = { name: string; project: string | null; text: string };

export const REMOVED_KEY = "removed:";
