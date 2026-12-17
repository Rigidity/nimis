import { applyPresets, type PromptTemplate, type ComposerChoices } from "@shared/templates";
import { NO_PROJECT } from "@shared/types";
import { useCallback, useSyncExternalStore } from "react";

/**
 * Unsent text in the composers, so nothing typed is lost: kept in memory, so it survives switching
 * threads even when storage fails, and in the renderer's localStorage, so it survives a restart.
 * Attachments aren't kept; they're files, not text.
 */

/** Each draft is its own localStorage item, under this prefix and the draft's key. */
export const DRAFT_PREFIX = "nimis.draft:";

/** The draft key for a thread's composer. */
export const threadDraftKey = (threadId: string) => `thread:${threadId}`;
/** The draft key for the new-thread page of a project or a particular Beads task. */
export const newThreadDraftKey = (projectId: string, beadId?: string) => `new:${projectId}` + (beadId ? ":" + beadId : "");
/** The draft key for the prompt of a fork of `threadId` after the reply at `seq`. */
export const forkDraftKey = (threadId: string, seq: number) => `fork:${threadId}:${seq}`;

/** The thread or project a draft belongs to. */
function draftOwner(key: string): { thread: string } | { project: string } | null {
  const [kind, id] = key.replace(/^role:/, "").split(":");
  if (kind === "thread" || kind === "fork") return { thread: id };
  if (kind === "new" && id !== NO_PROJECT) return { project: id };
  return null;
}

export const roleKey = (role: PromptTemplate) => role.id + ":" + role.updatedAt;

/** Apply a role even if it loads after the draft. Only explicit edits to this selection
 * override its presets. Removing a role restores the user's own choices. */
export function draftChoices(
  configured: { manual: ComposerChoices; overrides: Partial<ComposerChoices> }, role: PromptTemplate | undefined,
): ComposerChoices {
  return role ? { ...applyPresets(configured.manual, role), ...configured.overrides } : configured.manual;
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export class DraftStore {
  private readonly memory = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();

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

  /** Calls `listener` whenever the draft under `key` is saved; returns the unsubscribe. */
  subscribe(key: string, listener: () => void): () => void {
    const set = this.listeners.get(key) ?? new Set();
    set.add(listener);
    this.listeners.set(key, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(key);
    };
  }

  /** Saves the draft; an empty one is removed rather than kept. */
  set(key: string, text: string): boolean {
    // Kept in memory even when empty, so a draft storage couldn't drop doesn't come back from it.
    this.memory.set(key, text);
    let persisted = false;
    try {
      const storage = this.storage();
      if (text) storage?.setItem(DRAFT_PREFIX + key, text);
      else storage?.removeItem(DRAFT_PREFIX + key);
      persisted = !!storage;
    } catch {
      // Storage can be full or disabled; the draft is still kept in memory until a restart.
    }
    for (const listener of this.listeners.get(key) ?? []) listener();
    return persisted;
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
 * Like `useState` for a composer's text: the saved draft under `key`, saving every change. It follows
 * the store, so a write that outlives the component it came from (a failed send restoring the text
 * after the user switched threads and back, a toast's Undo) shows in whichever composer has the key.
 */
export function useDraft(key: string, store = drafts): [string, (text: string) => void] {
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [key, store]);
  const text = useSyncExternalStore(subscribe, () => store.get(key));
  const set = useCallback((next: string) => store.set(key, next), [key, store]);
  return [text, set];
}
