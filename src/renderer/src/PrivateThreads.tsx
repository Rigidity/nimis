// Nimis no longer has private threads. Those from before are withheld everywhere until the user keeps or
// deletes each one, so this asks: in a dialog at launch, then from a row in the sidebar until it's done.

import { LockKeyhole } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { PrivateThreads as Pending } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { drafts } from "./drafts";
import { errorText, showError } from "./errors";
import { localWindow } from "./localWindow";
import { timeAgoPhrase } from "./time";

type PrivateThread = Pending["threads"][number];

const LOAD_FAILED = "private-threads-failed";

/** The copies of the database the user has read about. */
const COPIES_SEEN = "nimis.privateCopiesSeen";

function copiesSeen(copies: string[]): boolean {
  try {
    const seen: unknown = JSON.parse(localStorage.getItem(COPIES_SEEN) ?? "[]");
    return Array.isArray(seen) && copies.every((path) => seen.includes(path));
  } catch {
    return false;
  }
}

/** What deleting the thread does to its files. */
export function deletionNote({ worktree, project, leftover }: PrivateThread): string {
  if (leftover) return `${leftover} They stay there.`;
  if (worktree?.atRisk) return `Its worktree stays in ${worktree.path}, because ${worktree.atRisk}.`;
  if (worktree) return "Its worktree goes too. A branch with unmerged commits is kept.";
  return project === null ? "Files it saved stay in its folder." : "Files in the project stay as they are.";
}

/** What the dialog says and offers. */
export function PrivateThreadsPrompt({ pending: { threads, unread, copies }, busy, confirming, setConfirming, keep, keepAll, remove, close }: {
  pending: Pending;
  /** The thread being answered for, or "all". */
  busy: string | null;
  /** The thread whose deletion waits to be confirmed. */
  confirming: string | null;
  setConfirming: (id: string | null) => void;
  keep: (id: string) => void;
  keepAll: () => void;
  remove: (thread: PrivateThread) => void;
  close: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{threads.length ? "Keep or delete your private threads?" : unread ? "Some private threads aren't ready" : "Your private threads"}</DialogTitle>
        <DialogDescription>
          {threads.length > 0
            ? "Nimis no longer has private threads. Until you decide, these are withheld from the sidebar, search, agents, your phone and other computers, and they can't run."
            : unread ? "Nimis no longer has private threads. It will ask about these once it can read them, and withholds them until then."
            : copies.length ? "Nimis no longer has private threads, and none is left to decide about." : "All done. Nothing is waiting for an answer."}
        </DialogDescription>
      </DialogHeader>
      <div className="grid content-start gap-4 overflow-y-auto text-sm">
        {threads.length > 0 && <>
          <p>
            <strong className="font-medium">A thread you keep becomes an ordinary thread.</strong> Agents and search on this computer can see it, and so can your
            connected phone. It starts hidden from your other computers, and its menu can show it there.
          </p>
          <ul className="divide-y rounded-md border">
            {threads.map((t) => (
              <li key={t.id} className="grid gap-2 p-3">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium" title={t.title}>{t.title}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {t.project ?? "No project"} · {timeAgoPhrase(t.updatedAt)}{t.worktree && (t.worktree.atRisk ? " · worktree stays if deleted" : " · worktree")}
                    </p>
                  </div>
                  {confirming !== t.id && <>
                    <Button size="sm" variant="outline" disabled={busy !== null} aria-label={`Keep ${t.title}`} onClick={() => keep(t.id)}>Keep</Button>
                    <Button size="sm" variant="ghost" className="text-destructive" disabled={busy !== null} aria-label={`Delete ${t.title}`}
                      onClick={() => setConfirming(t.id)}>Delete…</Button>
                  </>}
                </div>
                {confirming === t.id && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <p className="min-w-0 flex-1 basis-60 text-xs wrap-anywhere">Delete this thread and its history for good? {deletionNote(t)}</p>
                    <Button size="sm" variant="outline" autoFocus disabled={busy !== null} onClick={() => setConfirming(null)}>Cancel</Button>
                    <Button size="sm" variant="destructive" disabled={busy !== null} aria-label={`Delete ${t.title} for good`} onClick={() => remove(t)}>
                      {busy === t.id ? "Deleting…" : "Delete"}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>}
        {unread > 0 && (
          <p>
            Nimis couldn't prepare {unread === 1 ? "one conversation" : `${unread} conversations`} from its former private window. {unread === 1 ? "It's" : "They're"} still
            saved and withheld. Nimis tries again each time it starts; check that the disk isn't full.
          </p>
        )}
        {copies.length > 0 && (
          <div className="grid gap-1 text-xs text-muted-foreground">
            <p>
              Nimis copies its database before some updates. {copies.length === 1 ? "This copy" : "These copies"} can still hold private
              conversations, including any you delete here. Nimis won't delete {copies.length === 1 ? "it" : "them"}, so delete the {copies.length === 1 ? "file" : "files"} yourself if you
              don't want {copies.length === 1 ? "it" : "them"}:
            </p>
            {copies.map((path) => <code key={path} className="select-text wrap-anywhere">{path}</code>)}
          </div>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy !== null} onClick={close}>{threads.length ? "Decide later" : "Close"}</Button>
        {threads.length > 1 && <Button disabled={busy !== null} onClick={keepAll}>Keep all {threads.length}</Button>}
      </DialogFooter>
    </>
  );
}

/** Why a worktree stays after all, as deletionNote words it: one that's locked or has submodules, say, which git won't remove. */
const couldNotRemove = (error: unknown): string => `Nimis couldn't remove it (${errorText(error)})`;

/** The thread with why its worktree stays, if deleting it failed before. Deleting it again leaves the worktree. */
export const withStuck = (t: PrivateThread, why: string | undefined): PrivateThread =>
  t.worktree && why ? { ...t, worktree: { ...t.worktree, atRisk: t.worktree.atRisk ?? why } } : t;

/** Deletes the thread, and its worktree unless that holds unsaved work. `stuck` is told why the worktree couldn't be removed. */
export async function deletePrivateThread({ id, worktree }: PrivateThread, stuck: (why: string) => void): Promise<void> {
  const removes = !!worktree && !worktree.atRisk;
  const { keptBranch } = await window.nimis.deleteThread(id, removes).catch((error) => {
    if (removes) stuck(couldNotRemove(error));
    throw error;
  });
  // No event says it's gone, since none said it was there.
  drafts.discardThread(id);
  if (keptBranch) toast.info(`Kept the branch ${keptBranch}: it has commits that aren't merged.`);
}

/** Loads what's waiting and opens the dialog about it, once. Returns what stops it. */
export function askAtLaunch(load: () => Promise<Pending>, open: () => void): () => void {
  let asked = false;
  const ask = () => load().then(({ threads, unread, copies }) => {
    toast.dismiss(LOAD_FAILED);
    if (!asked && (threads.length || unread || (copies.length && !copiesSeen(copies)))) open();
    asked = true;
  }, () => {
    // Withheld threads would look deleted if nothing said this failed.
    toast.error("Couldn't check for private threads.", { id: LOAD_FAILED, duration: Infinity, action: { label: "Retry", onClick: () => void ask() } });
  });
  void ask();
  // Only a sandbox's page gets this, when its server is back. The app reloads the window instead.
  return window.nimis.onEvent((e) => { if (e.type === "resync") void ask(); });
}

/** The dialog opens by itself, so a key pressed for something else must not keep or delete a thread: focus goes to the dialog, not a button. */
export function focusDialog(e: Event): void {
  e.preventDefault();
  (e.currentTarget as HTMLElement).focus();
}

export function PrivateThreads() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  /** Why a thread's worktree couldn't be removed with it, by thread id. Deleting it again leaves the worktree. */
  const [stuck, setStuck] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const next = await window.nimis.listPrivateThreads();
    setPending(next);
    return next;
  }, []);
  useEffect(() => localWindow() ? askAtLaunch(load, () => setOpen(true)) : undefined, [load]);

  if (!pending) return null;
  const { unread, copies } = pending;
  const threads = pending.threads.map((t) => withStuck(t, stuck[t.id]));
  const waiting = threads.length + unread;

  const answer = async (id: string, act: () => Promise<void>) => {
    setBusy(id);
    let failed = false;
    try {
      await act();
    } catch (error) {
      failed = true;
      showError(error);
    }
    // Loaded even after a failure: a worktree can have changed since it was listed.
    await load().catch(() => {});
    // A delete that failed asks again, saying what it leaves this time.
    if (!failed) setConfirming(null);
    setBusy(null);
  };
  const remove = (thread: PrivateThread) => answer(thread.id, () =>
    deletePrivateThread(thread, (why) => setStuck((old) => ({ ...old, [thread.id]: why }))));
  const dismiss = () => {
    setOpen(false);
    setConfirming(null);
  };
  const close = () => {
    dismiss();
    try {
      if (copies.length) localStorage.setItem(COPIES_SEEN, JSON.stringify(copies));
    } catch {
      // It's shown again at the next launch.
    }
  };

  return (
    <>
      {waiting > 0 && (
        <div className="px-2 pb-1">
          <Button variant="outline" size="sm" className="w-full justify-start" onClick={() => setOpen(true)}>
            <LockKeyhole /> <span className="truncate">{waiting === 1 ? "1 private thread" : `${waiting} private threads`} {threads.length ? (waiting === 1 ? "needs an answer" : "need an answer") : (waiting === 1 ? "isn't ready" : "aren't ready")}</span>
          </Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={(next) => next ? setOpen(true) : waiting ? dismiss() : close()}>
        <DialogContent className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl" onOpenAutoFocus={focusDialog}>
          <PrivateThreadsPrompt pending={{ ...pending, threads }} busy={busy} confirming={confirming} setConfirming={setConfirming} close={close}
            keep={(id) => void answer(id, () => window.nimis.keepPrivateThread(id))}
            keepAll={() => void answer("all", async () => { for (const { id } of threads) await window.nimis.keepPrivateThread(id); })}
            remove={(thread) => void remove(thread)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
