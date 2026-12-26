/**
 * A feature an update removed from someone who was using it, with what the notice says about it (see
 * RemovedNotice). The migration that removes a feature saves one, only where it was in use, under
 * REMOVED_KEY plus the feature's name. It stays until the user dismisses the notice.
 */
export type RemovedFeature = { feature: "beads"; projects: string[]; links: number };

export const REMOVED_KEY = "removed:";
