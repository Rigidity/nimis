import { trackEdits } from "./reloadDrafts";
import { useSyncExternalStore } from "react";
import type { Settings } from "@shared/types";
import { errorText } from "./errors";

/** A write was acknowledged, so Retry must only repeat its refresh. */
export class RefreshFailure extends Error {
  constructor(error: unknown, readonly refresh: () => Promise<void>) {
    super("Saved, but couldn't refresh. " + errorText(error));
  }
}

type Edit<T> = {
  refresh?: () => Promise<void>;
  patch: Partial<T>;
  base: Partial<T>;
  error?: string;
  deferred?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  write: (patch: Partial<T>, base: Partial<T>) => Promise<unknown>;
};

/**
 * A queue lives outside the view, so switching pages never cancels an edit.
 * Group dependent fields (custom editor + command), debounce typing and
 * serialize writes. A rejected group doesn't block the other settings.
 */
export class Autosave<T extends object> {
  private readonly ref = new WeakRef(this);
  private edits = new Map<string, Edit<T>>();
  private listeners = new Set<() => void>();
  private writing = false;
  private snapshot = { patch: {} as Partial<T>, errors: [] as string[], pending: false };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get = () => this.snapshot;

  private publish() {
    const edits = [...this.edits.values()];
    trackEdits(this.ref, edits.some(edit => !edit.refresh));
    this.snapshot = {
      patch: Object.assign({}, ...edits.map(e => e.patch)),
      errors: edits.flatMap(e => e.error ? [e.error] : []),
      pending: edits.some(e => !e.error),
    };
    this.listeners.forEach(fn => fn());
  }

  edit<K extends keyof T>(source: Partial<T>, key: K, value: T[K], write: Edit<T>["write"], group = String(key), delay: number | null = 350) {
    const previous = this.edits.get(group);
    const old = previous?.refresh ? undefined : previous;
    clearTimeout(old?.timer);
    const edit: Edit<T> = {
      patch: { ...old?.patch, [key]: value },
      base: { [key]: previous?.refresh ? previous.patch[key] : source[key], ...old?.base },
      write,
    };
    this.edits.set(group, edit);
    if (delay === null) edit.deferred = true;
    else edit.timer = setTimeout(() => {
      edit.timer = undefined;
      void this.drain();
    }, delay);
    this.publish();
  }

  flush = () => {
    for (const edit of this.edits.values()) {
      clearTimeout(edit.timer);
      edit.timer = undefined;
      edit.deferred = false;
    }
    void this.drain();
  };

  // Recover a version conflict by moving the failed edit into a new item.
  takeFailed() {
    for (const [key, edit] of this.edits) if (edit.error) this.edits.delete(key);
    this.publish();
  }

  retry = () => {
    for (const edit of this.edits.values()) edit.error = undefined;
    this.publish();
    void this.drain();
  };

  private async drain() {
    if (this.writing) return;
    this.writing = true;
    for (;;) {
      const ready = [...this.edits].find(([, e]) => !e.deferred && !e.timer && !e.error);
      if (!ready) break;
      const [group, sent] = ready;
      let failure: string | undefined;
      try {
        if (sent.refresh) await sent.refresh();
        else await sent.write(sent.patch, sent.base);
      } catch (error) {
        if (error instanceof RefreshFailure) sent.refresh = error.refresh;
        failure = sent.refresh ? errorText(error) : "Couldn't save. " + errorText(error);
      }
      const current = this.edits.get(group)!;
      const acknowledged = !failure || !!sent.refresh;
      if (acknowledged && current !== sent) {
        // Advance even after a failed refresh. Only the read failed, so a newer
        // batch must not replay acknowledged siblings or use a stale base.
        for (const key of Object.keys(sent.patch) as (keyof T)[]) {
          if (!Object.hasOwn(current.patch, key)) continue;
          if (current.patch[key] === sent.patch[key]) {
            delete current.patch[key];
            delete current.base[key];
          } else current.base[key] = sent.patch[key];
        }
      }
      if (current === sent || !Object.keys(current.patch).length) {
        clearTimeout(current.timer);
        if (!failure) this.edits.delete(group);
        else {
          sent.error = failure;
          this.edits.set(group, sent);
          if (!this.listeners.size) this.onBackgroundError?.(failure);
        }
      }
      this.publish();
    }
    this.writing = false;
  }

  constructor(private onBackgroundError?: (error: string) => void) {}
}

/** The settings saved in one write, because one without the other could be a choice nobody made. */
export function settingGroup(key: keyof Settings): string {
  switch (key) {
    case "editorCommand": return "editor";
    case "terminalCommand": return "terminal";
    case "providers": case "defaultModel": case "utilityModel": return "models";
    case "resolveConflicts": case "notifyPrActivity": return "prProblems";
    default: return key;
  }
}

export function useEdits<T extends object>(queue: Autosave<T>) {
  return useSyncExternalStore(queue.subscribe, queue.get);
}
