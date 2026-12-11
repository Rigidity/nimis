import { useCallback, useState } from "react";

/**
 * Unsent text in the composers, so nothing typed is lost: kept in memory, so it survives switching
 * threads even when storage fails, and in the renderer's localStorage, so it survives a restart.
 * Attachments aren't kept; they're files, not text.
 */

/** Each draft is its own localStorage item, under this prefix and the draft's key. */
export const DRAFT_PREFIX = "nimis.draft:";

/** The draft key for a thread's composer. */
export const threadDraftKey = (threadId: string) => `thread:${threadId}`;
/** The draft key for the new-thread page of a project. */
export const newThreadDraftKey = (projectId: string) => `new:${projectId}`;
/** The draft key for the prompt of a fork of `threadId` after the reply at `seq`. */
export const forkDraftKey = (threadId: string, seq: number) => `fork:${threadId}:${seq}`;

/** The thread or project a draft belongs to. */
function draftOwner(key: string): { thread: string } | { project: string } | null {
  const [kind, id] = key.split(":");
  if (kind === "thread" || kind === "fork") return { thread: id };
  if (kind === "new") return { project: id };
  return null;
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export class DraftStore {
  private readonly memory = new Map<string, string>();

  constructor(private readonly storage: () => DraftStorage | undefined) {}

  get(key: string): string {
    const kept = this.memory.get(key);
    if (kept !== undefined) return kept;
    try {
      return this.storage()?.getItem(DRAFT_PREFIX + key) ?? "";
    } catch {
      return "";
    }
  }

  /** Saves the draft; an empty one is removed rather than kept. */
  set(key: string, text: string): void {
    if (text) this.memory.set(key, text);
    else this.memory.delete(key);
    try {
      const storage = this.storage();
      if (text) storage?.setItem(DRAFT_PREFIX + key, text);
      else storage?.removeItem(DRAFT_PREFIX + key);
    } catch {
      // Storage can be full or disabled; the draft is still kept in memory until a restart.
    }
  }

  /** Drops the drafts of threads and projects that no longer exist. */
  prune(threadIds: ReadonlySet<string>, projectIds: ReadonlySet<string>): void {
    this.discard((key) => {
      const owner = draftOwner(key);
      if (!owner) return false;
      return "thread" in owner ? !threadIds.has(owner.thread) : !projectIds.has(owner.project);
    });
  }

  /** Drops a deleted thread's drafts: its composer's, and those of forks of it not yet started. */
  discardThread(threadId: string): void {
    this.discard((key) => {
      const owner = draftOwner(key);
      return !!owner && "thread" in owner && owner.thread === threadId;
    });
  }

  private discard(stale: (key: string) => boolean): void {
    for (const key of [...this.memory.keys()]) if (stale(key)) this.memory.delete(key);
    try {
      const storage = this.storage();
      if (!storage) return;
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const item = storage.key(i);
        if (item?.startsWith(DRAFT_PREFIX)) keys.push(item.slice(DRAFT_PREFIX.length));
      }
      for (const key of keys) if (stale(key)) storage.removeItem(DRAFT_PREFIX + key);
    } catch {
      // Nothing to clean up when storage can't be read.
    }
  }
}

/** The app's drafts. Storage is looked up when used, so importing this works where there's none (tests). */
export const drafts = new DraftStore(() => globalThis.localStorage);

/**
 * Like `useState` for a composer's text, starting from the saved draft under `key` and saving every
 * change. It reads the draft only when it mounts, so callers remount (a React `key`) per draft key.
 */
export function useDraft(key: string): [string, (text: string) => void] {
  const [text, setText] = useState(() => drafts.get(key));
  const set = useCallback(
    (next: string) => {
      drafts.set(key, next);
      setText(next);
    },
    [key],
  );
  return [text, set];
}
