// A thread on a linked computer, as this computer's own components know it. Its id names the computer too,
// so nothing here can take it for one of this computer's threads: a call with it goes to that computer
// (see pairedApi.ts) or fails.

import type { Thread } from "@shared/types";

const PREFIX = "paired/";

/** The id of the thread `id` on the computer paired as `trustId`, or of a project there. */
export const pairedId = (trustId: string, id: string): string => `${PREFIX}${trustId}/${id}`;
/** The id of something in such a thread: a queued message, or an upload for it. */
export const pairedPart = (thread: string, id: string): string => `${thread}/${id}`;

export interface PairedRef {
  trustId: string;
  /** The thread's or project's own id, as its computer knows it. */
  id: string;
  /** The whole id, without the part. */
  thread: string;
  part?: string;
}

export function pairedRef(value: unknown): PairedRef | null {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) return null;
  const [, trustId, id, ...rest] = value.split("/");
  if (!trustId || !id) return null;
  return { trustId, id, thread: pairedId(trustId, id), ...(rest.length && { part: rest.join("/") }) };
}

export const isPaired = (threadId: string | null | undefined): boolean => !!threadId?.startsWith(PREFIX);

/** A thread's id as its own computer knows it, which messages about it use. */
export const ownId = (threadId: string): string => pairedRef(threadId)?.id ?? threadId;

/** The thread as this computer's components take it. What it refers to keeps its own ids, which ThreadRefs looks up. */
export function pairedThread(trustId: string, thread: Thread): Thread {
  const id = pairedId(trustId, thread.id);
  return { ...thread, id, links: thread.links.map((link) => ({ ...link, threadId: id })) };
}
