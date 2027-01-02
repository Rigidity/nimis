import { editedNames, joinMessage, trimMessage, type MessageText } from "@shared/plainNames";
import type { ProviderId } from "@shared/providers";
import { applyPresets, type PromptTemplate, type ComposerChoices } from "@shared/templates";
import { EFFORT_LEVELS, NO_PROJECT, upgradePermissionMode, PERMISSION_MODES } from "@shared/types";
import { pairedRef } from "./pairedId";
import { insertTranscript } from "./voice";
import { useCallback, useSyncExternalStore } from "react";

/**
 * Unsent text in the composers and unsaved forms, so nothing typed is lost: kept in memory, so it survives switching
 * threads even when storage fails, and in the renderer's localStorage, so it survives a restart.
 * Attachments aren't kept; they're files, not text.
 */

/** Each draft is its own localStorage item, under this prefix and the draft's key. */
export const DRAFT_PREFIX = "nimis.draft:";

/** The draft key for a thread's composer. */
export const threadDraftKey = (threadId: string) => `thread:${threadId}`;
/** The draft key for the message a thread's composer is replying to (a reply block; see messageRefs.ts). */
export const replyDraftKey = (threadId: string) => `reply:${threadDraftKey(threadId)}`;
/** The draft key for the lines of changes quoted in a thread's composer (see readQuotes in diffQuotes.ts). */
export const quotesDraftKey = (threadId: string) => `quotes:${threadDraftKey(threadId)}`;
/** The draft key for a thread's side chat. */
export const sideDraftKey = (threadId: string) => `side:${threadId}`;
/** The draft key for the changes an assistant's new session was asked for (see requestedSession.ts). */
export const assistantDraftKey = (threadId: string) => `assistant:${threadId}`;
/** The draft key for an unsaved edit of a message in a thread's queue (see queueEdits.ts). */
export const queueEditKey = (threadId: string, messageId: string) => `queued:${threadId}:${messageId}`;
/** The draft key for the new-thread page of a project, or of a particular GitHub issue ("owner/repo#12"). */
export const newThreadDraftKey = (projectId: string, task?: string) => `new:${projectId}` + (task ? ":" + task : "");
/** The draft key for the account picked on the new-thread page whose prompt is under `key`. */
export const accountDraftKey = (key: string) => `account:${key}`;
/** The draft key for the prompt of a fork of `threadId` after the reply at `seq`. */
export const forkDraftKey = (threadId: string, seq: number) => `fork:${threadId}:${seq}`;

/** The draft key for a dashboard item's card. It belongs to no thread: the item can outlive the one that asked. */
export const itemDraftKey = (itemId: string) => `item:${itemId}`;
/** The draft key for a thread's edited commit message and PR (see commitPrEdits.ts). */
export const commitPrDraftKey = (threadId: string) => `commit-pr:${threadId}`;
/** The draft key for a template not created yet: its kind, or what it's a copy of (see keptForm.ts). */
export const templateDraftKey = (slot: string) => `template:${slot}`;
/** The draft key for the schedule editor: a schedule's id, or one starting with "new" (see keptForm.ts). */
export const scheduleDraftKey = (slot: string) => `schedule:${slot}`;
/** The draft key for which form was open on a page, so it's open again when the user comes back. */
export const openDraftKey = (page: string) => `open:${page}`;

/** The thread or project a draft belongs to. */
function draftOwner(key: string): { thread: string } | { project: string } | null {
  const [kind, id] = key.replace(/^(?:role|reply|quotes|account):/, "").split(":");
  if (kind === "thread" || kind === "side" || kind === "fork" || kind === "queued" || kind === "assistant" || kind === "commit-pr") return { thread: id };
  if (kind === "new" && id !== NO_PROJECT) return { project: id };
  return null;
}

export const roleKey = (role: PromptTemplate) => role.id + ":" + role.updatedAt;

/** Store overrides with the exact role revision so reopening a draft cannot restore
 * broader presets over a user's explicit choices. Invalid selections stay blocked. */
export function roleDraft(key: string, overrides: Partial<ComposerChoices> = {}): string {
  return JSON.stringify({ key, overrides });
}

/** A new preset wins where specified. Keep manual choices for every unset field. */
export function selectRoleDraft(role: PromptTemplate, manualEdits: Partial<ComposerChoices>): string {
  const overrides = { ...manualEdits };
  for (const field of ["workspace", "permissionMode", "model", "effort"] as const) {
    if (role[field] !== null) delete overrides[field];
  }
  return roleDraft(roleKey(role), overrides);
}

export function readRoleDraft(raw: string): { key: string; overrides: Partial<ComposerChoices> } | undefined {
  if (!raw) return;
  try {
    const { key, overrides } = JSON.parse(raw);
    if (typeof key !== "string" || !overrides || typeof overrides !== "object" || Array.isArray(overrides)) return;
    if ("permissionMode" in overrides) overrides.permissionMode = upgradePermissionMode(overrides.permissionMode);
    for (const [field, value] of Object.entries(overrides)) {
      if (field === "workspace" && (value === "local" || value === "worktree")) continue;
      if (field === "permissionMode" && PERMISSION_MODES.some(mode => mode.value === value)) continue;
      if (field === "effort" && EFFORT_LEVELS.some(level => level.value === value)) continue;
      if (field === "model" && typeof value === "string" && value.trim()) continue;
      return;
    }
    return { key, overrides };
  } catch {
    return;
  }
}

/** Apply a role even if it loads after the draft. Only explicit edits to this selection
 * override its presets. Removing a role restores the user's own choices. */
export function draftChoices(
  configured: { manual: ComposerChoices; overrides: Partial<ComposerChoices> }, role: PromptTemplate | undefined,
): ComposerChoices {
  return role ? { ...applyPresets(configured.manual, role), ...configured.overrides } : configured.manual;
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** A snapshot includes both the displayed text and its formatting. */
export function readDraft(snapshot: string): MessageText {
  if (snapshot.startsWith("\0")) {
    try { return JSON.parse(snapshot.slice(1)); } catch { return { text: "" }; }
  }
  return { text: snapshot };
}

export class DraftStore {
  private readonly memory = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Threads discarded while the app runs, for text that arrives late (see addLate). */
  private readonly discarded = new Set<string>();

  constructor(private readonly storage: () => DraftStorage | undefined) {}

  get(key: string): string {
    return this.message(key).text;
  }

  message(key: string): MessageText {
    return readDraft(this.snapshot(key));
  }

  snapshot(key: string): string {
    const kept = this.memory.get(key);
    if (kept !== undefined) return kept;
    try {
      return this.storage()?.getItem(DRAFT_PREFIX + key) ?? "";
    } catch {
      return "";
    }
  }

  /** A reload would lose edits if a write failed or another tab replaced our draft. */
  hasMemoryOnlyDraft(): boolean {
    try {
      for (const [key, snapshot] of this.memory) {
        if (snapshot && this.storage()?.getItem(DRAFT_PREFIX + key) !== snapshot) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** An answer from the timeline or side chat, or the user's own words, ready to add to the editable draft. */
  withAnswer(key: string, answer: string | MessageText): MessageText {
    return joinMessage([this.message(key), answer], "\n");
  }

  trimmed(key: string): MessageText {
    return trimMessage(this.message(key));
  }

  /** Older desktops take only text. A marked Codex draft needs a newer owner. */
  forDesktop(key: string, provider: ProviderId | undefined, acceptsPlainNames?: boolean): MessageText | undefined {
    const message = this.trimmed(key);
    if (acceptsPlainNames || !message.plainNames) return message;
    if (provider === "claude") return { text: message.text };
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
  set(key: string, text: string, picked?: number, cursor?: number, snapshot = this.snapshot(key)): boolean {
    const names = editedNames(readDraft(snapshot), text, cursor);
    return this.save(key, { text, plainNames: names.filter(pos => pos !== picked) });
  }

  save(key: string, message: MessageText): boolean {
    // Kept in memory even when empty, so a draft storage couldn't drop doesn't come back from it.
    const { text, plainNames } = message;
    const snapshot = plainNames?.length || text.startsWith("\0") ? "\0" + JSON.stringify(message) : text;
    this.memory.set(key, snapshot);
    let persisted = false;
    try {
      const storage = this.storage();
      if (text) storage?.setItem(DRAFT_PREFIX + key, snapshot);
      else storage?.removeItem(DRAFT_PREFIX + key);
      persisted = !!storage;
    } catch {
      // A shorter marker can still fit at quota. Block a previously saved role
      // instead of restoring broader presets if a new override could not be saved.
      if (key.startsWith("role:")) {
        try { this.storage()?.setItem(DRAFT_PREFIX + key, "!"); } catch { /* Storage unavailable. */ }
      }
    }
    for (const listener of this.listeners.get(key) ?? []) listener();
    return persisted;
  }

  /** Adds text that was still on its way when the composer was left to the end of its draft, unless the thread is gone. */
  addLate(key: string, text: string): void {
    const owner = draftOwner(key);
    if (owner && "thread" in owner && this.discarded.has(owner.thread)) return;
    const draft = this.get(key);
    this.set(key, insertTranscript(draft, draft.length, draft.length, text).value);
  }

  /** The draft as it was at `snapshot` was sent: clears it, but for text added after it meanwhile. */
  clearSent(key: string, snapshot: string): void {
    const now = this.get(key);
    const { text } = readDraft(snapshot);
    if (this.snapshot(key) === snapshot) this.set(key, "");
    else if (text && now.startsWith(text)) this.set(key, now.slice(text.length).trimStart());
  }

  /** Drops the drafts of threads and projects that no longer exist. Those on linked computers aren't listed (see pruneUnlinked). */
  prune(threadIds: ReadonlySet<string>, projectIds: ReadonlySet<string>): void {
    this.discard((key) => {
      const owner = draftOwner(key);
      if (!owner || pairedRef("thread" in owner ? owner.thread : owner.project)) return false;
      return "thread" in owner ? !threadIds.has(owner.thread) : !projectIds.has(owner.project);
    });
  }

  /** Drops the drafts for computers that aren't linked any more. */
  pruneUnlinked(trustIds: ReadonlySet<string>): void {
    this.discard((key) => {
      if (key.startsWith(itemDraftKey("paired/"))) {
        const item = pairedRef(key.slice(itemDraftKey("").length));
        return !!item && !trustIds.has(item.trustId);
      }
      const owner = draftOwner(key);
      const ref = owner && pairedRef("thread" in owner ? owner.thread : owner.project);
      return !!ref && !trustIds.has(ref.trustId);
    });
  }

  /** Drops a deleted thread's drafts: its composer's, its side chat's, and those of forks of it not yet started. */
  discardThread(threadId: string): void {
    this.discarded.add(threadId);
    this.discard((key) => {
      const owner = draftOwner(key);
      return !!owner && "thread" in owner && owner.thread === threadId;
    });
  }

  /** Drops a thread's unsaved queue edits whose messages have left the queue: sent as they were, or removed. `except` some keys. Returns what they held. */
  pruneQueueEdits(threadId: string, messageIds: readonly string[], except: readonly string[] = []): string[] {
    const kept = new Set([...messageIds.map((id) => queueEditKey(threadId, id)), ...except]);
    const stale = (key: string) => key.startsWith(queueEditKey(threadId, "")) && !kept.has(key);
    const dropped = [...new Set([...this.memory.keys(), ...this.keys()])].filter(stale).map((key) => this.get(key)).filter(Boolean);
    this.discard(stale);
    return dropped;
  }

  /** Drops what was typed in the cards of dashboard items that no longer exist (see itemDraftKey). */
  pruneItems(itemIds: readonly string[], trust?: string): void {
    const kept = new Set(itemIds.map(itemDraftKey));
    const prefix = itemDraftKey(trust ? `paired/${trust}/` : "");
    this.discard((key) => key.startsWith(prefix) && (!!trust || !key.startsWith(itemDraftKey("paired/"))) && !kept.has(key));
  }

  /** Drops the unsaved edits of schedules that no longer exist. */
  pruneSchedules(ids: readonly string[]): void {
    const kept = new Set(ids.map(scheduleDraftKey));
    this.discard((key) => key.startsWith(scheduleDraftKey("")) && !key.startsWith(scheduleDraftKey("new")) && !kept.has(key));
  }

  private discard(stale: (key: string) => boolean): void {
    for (const key of [...this.memory.keys()]) if (stale(key)) this.memory.delete(key);
    try {
      for (const key of this.keys()) if (stale(key)) this.storage()?.removeItem(DRAFT_PREFIX + key);
    } catch {
      // Nothing to clean up when storage can't be read.
    }
  }

  /** The keys of the drafts in storage: none when it can't be read. */
  keys(): string[] {
    try {
      const storage = this.storage();
      const items = Array.from({ length: storage?.length ?? 0 }, (_, i) => storage?.key(i));
      return items.flatMap((item) => (item?.startsWith(DRAFT_PREFIX) ? [item.slice(DRAFT_PREFIX.length)] : []));
    } catch {
      return [];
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
export function useDraft(key: string, store = drafts): [string, (text: string, picked?: number, cursor?: number) => void, string] {
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [key, store]);
  const current = () => store.snapshot(key);
  const snapshot = useSyncExternalStore(subscribe, current, current);
  const set = useCallback((next: string, picked?: number, cursor?: number) => store.set(key, next, picked, cursor, snapshot), [key, store, snapshot]);
  return [readDraft(snapshot).text, set, snapshot];
}
