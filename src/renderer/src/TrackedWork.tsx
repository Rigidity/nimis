// The assistant's tracked work, in Settings → Assistant: what it has taken on and where each item
// stands and the mode the user granted it, so the user can see it's being followed through, end a
// mode, and drop what they no longer want.

import { useEffect, useState } from "react";
import type { Project, Thread } from "@shared/types";
import { workModeLabels, type TrackedWork } from "@shared/tracker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { errorText, showError } from "./errors";
import { timeAgoPhrase } from "./time";

/** How many closed items the card shows under the open ones. */
const CLOSED_SHOWN = 5;

/**
 * The assistant's open tracked work and the latest `closed` closed items, kept current. `items` is
 * undefined until the first load; a failed load keeps the last list and says why in `error`.
 */
export function useTrackedWork(closed: number): { items: TrackedWork[] | undefined; error: string } {
  const [items, setItems] = useState<TrackedWork[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let version = 0;
    const load = () => {
      const current = ++version;
      window.nimis.listTrackedWork(closed).then(
        (list) => { if (current === version) { setItems(list); setError(""); } },
        (err) => { if (current === version) setError(errorText(err)); },
      );
    };
    const off = window.nimis.onEvent((event) => {
      if (event.type === "tracker-changed" || event.type === "thread-deleted" || event.type === "resync") load();
    });
    load();
    return () => { version++; off(); };
  }, [closed]);
  return { items, error };
}

export function TrackedWorkCard({ threads, projects, onOpenThread }: {
  threads: Thread[];
  projects: Project[];
  onOpenThread: (id: string) => void;
}) {
  const { items, error } = useTrackedWork(CLOSED_SHOWN);
  const [dropping, setDropping] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function endGrant(id: string) {
    setBusy(true);
    try {
      await window.nimis.endWorkGrant(id);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  async function drop(id: string) {
    setBusy(true);
    try {
      await window.nimis.dropTrackedWork(id);
      setDropping(null);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  const owner = (w: TrackedWork) => {
    const id = w.ownerId;
    if (!id) return "Assistant";
    const thread = threads.find(t => t.id === id);
    if (!thread) return id;
    const project = projects.find(p => p.id === thread.projectId);
    return (
      <button type="button" className="text-left underline underline-offset-2" onClick={() => onOpenThread(id)}>
        {project && project.name + " · "}{thread.title || id}
      </button>
    );
  };
  const open = items?.filter((w) => w.status === "open") ?? [];
  const settledOwner = open.find(w => w.id === dropping)?.ownerId;
  const deferred = settledOwner && threads.some(t => t.id === settledOwner && t.settledAt !== null);
  const last = deferred && open.filter(w => w.ownerId === settledOwner).length === 1;
  const closed = items?.filter((w) => w.status !== "open") ?? [];
  return (
    <Card className="gap-3 px-4.5 py-4 text-sm">
      <div className="space-y-1">
        <h3 className="font-medium">Tracked work</h3>
        <p className="text-xs text-muted-foreground">
          Each thread keeps its own list. Use End to withdraw a mode you granted. Dropping an item ends its grant and leaves its threads in place.
        </p>
      </div>
      {!items ? <p>{error || "Loading…"}</p> : (
        <>
          {open.length > 0 && (
            <p className="text-xs text-muted-foreground">
              End and Drop take effect immediately. Sending the stop instruction can start a turn and use your plan, even if the owner is snoozed.
            </p>
          )}
          {!open.length && <p className="text-muted-foreground">Nothing in progress.</p>}
          {open.map((w) => (
            <div key={w.id} className="space-y-1.5 border-t pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium wrap-anywhere">{w.title}</span>
                {w.mode !== "normal" && <Badge variant="secondary">{workModeLabels[w.mode]}</Badge>}
                {w.waitingOnUser && <Badge variant="outline" className="border-warning text-warning">Waiting on you</Badge>}
              </div>
              <p className="text-xs text-muted-foreground wrap-anywhere">Tracked by {owner(w)}</p>
              <p className="wrap-anywhere"><span className="text-muted-foreground">Next: </span>{w.nextStep}</p>
              {w.doneWhen && <p className="wrap-anywhere"><span className="text-muted-foreground">Done when: </span>{w.doneWhen}</p>}
              {w.grant && (
                <div className="flex items-start gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs">
                  <p className="min-w-0 flex-1 wrap-anywhere">
                    <span className="text-muted-foreground">{workModeLabels[w.grant.mode]}, from your message {timeAgoPhrase(w.grant.grantedAt)}: </span>
                    &ldquo;{w.grant.quote}&rdquo;
                  </p>
                  <Button size="xs" variant="ghost" className="-my-0.5 shrink-0" disabled={busy} onClick={() => void endGrant(w.grant!.id)}>End</Button>
                </div>
              )}
              <ThreadLinks ids={w.threadIds} threads={threads} projects={projects} onOpenThread={onOpenThread} />
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {w.pr && <span>{w.pr}</span>}
                <span>Updated {timeAgoPhrase(w.updatedAt)}</span>
                {dropping === w.id ? (
                  <span className="ml-auto flex gap-2">
                    <Button size="xs" variant="destructive" disabled={busy} onClick={() => void drop(w.id)}>Drop it</Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => setDropping(null)}>Cancel</Button>
                  </span>
                ) : (
                  <Button size="xs" variant="ghost" className="ml-auto" disabled={busy} onClick={() => setDropping(w.id)}>Drop</Button>
                )}
              </div>
              {dropping === w.id && (
                <p className="text-xs text-muted-foreground">
                  Any granted mode ends. {deferred ? "The settled owner will see the stop instruction only if resumed." : "The stop instruction may start a turn immediately and use your plan."}
                  {last && " This is its last open item. Automatic cleanup could delete the settled thread as soon as the next check."}
                </p>
              )}
            </div>
          ))}
          {closed.length > 0 && (
            <div className="space-y-1 border-t pt-3 text-xs text-muted-foreground">
              <p className="font-medium">Recently closed</p>
              {closed.map((w) => (
                <p key={w.id} className="wrap-anywhere">
                  {w.status === "done" ? "Done" : "Dropped"}: {w.title} · {owner(w)}{w.outcome ? ` · ${w.outcome}` : ""}
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function ThreadLinks({ ids, threads, projects, onOpenThread }: {
  ids: string[];
  threads: Thread[];
  projects: Project[];
  onOpenThread: (id: string) => void;
}) {
  if (!ids.length) return <p className="text-xs text-muted-foreground">No threads started yet.</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {ids.map((id) => {
        const t = threads.find((thread) => thread.id === id);
        if (!t) return <Badge key={id} variant="outline" className="text-muted-foreground">Deleted thread</Badge>;
        const project = projects.find((p) => p.id === t.projectId)?.name;
        return (
          <Button key={id} size="xs" variant="outline" className="max-w-full" onClick={() => onOpenThread(id)}>
            <span className="truncate">{project ? `${project} · ` : ""}{t.title}</span>
            <span className="shrink-0 text-muted-foreground">{t.settledAt !== null ? "settled" : t.status}</span>
          </Button>
        );
      })}
    </div>
  );
}
