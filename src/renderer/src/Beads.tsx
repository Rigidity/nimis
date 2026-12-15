import { useEffect, useState } from "react";
import { ListChecks, RefreshCw } from "lucide-react";
import { BEAD_VIEWS, type Bead, type BeadView, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { errorText, showError } from "./errors";

export function Beads({ thread }: { thread: Thread }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button className="no-drag flex max-w-48 items-center gap-1.5 hover:text-foreground" aria-label="Beads tasks">
          <ListChecks /><span className="truncate">{thread.beadId ?? "Beads"}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="no-drag w-96 max-w-[95vw] space-y-3 text-sm">
        <TaskList key={thread.beadId} thread={thread} />
      </PopoverContent>
    </Popover>
  );
}

function TaskList({ thread }: { thread: Thread }) {
  const [view, setView] = useState<BeadView>(thread.beadId ? "linked" : "ready");
  const [refresh, setRefresh] = useState(0);
  const [tasks, setTasks] = useState<Bead[]>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reserved, setReserved] = useState<boolean>();
  useEffect(() => {
    let version = 0;
    const update = async () => {
      const current = ++version;
      try {
        const goal = await window.nimis.getGoal();
        if (current === version) setReserved(!!goal?.beads && goal.state !== "cancelled" && goal.jobs.some(j => j.threadId === thread.id));
      } catch (error) {
        if (current === version) { setReserved(undefined); showError(error); }
      }
    };
    void update();
    const off = window.nimis.onEvent(event => {
      if (event.type === "goal-changed" || event.type === "resync") void update();
    });
    return () => { version++; off(); };
  }, [thread.id, refresh]);
  useEffect(() => {
    let active = true;
    setTasks(undefined);
    setError("");
    window.nimis.listBeads(thread.id, view).then(
      rows => { if (active) setTasks(rows); },
      err => { if (active) setError(errorText(err)); },
    );
    return () => { active = false; };
  }, [thread.id, view, refresh]);

  async function link(id: string | null) {
    setSaving(true);
    try {
      await window.nimis.linkBead(thread.id, id);
    } catch (err) {
      showError(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="flex items-center gap-1">
        <strong className="mr-auto">Beads</strong>
        {BEAD_VIEWS.map(tab => (
          <Button key={tab} size="xs" className="capitalize" aria-pressed={view === tab}
            variant={view === tab ? "secondary" : "ghost"} onClick={() => setView(tab)}>{tab}</Button>
        ))}
        <Button size="icon-xs" variant="ghost" aria-label="Refresh tasks" onClick={() => setRefresh(n => n + 1)}><RefreshCw /></Button>
      </div>
      <div className="max-h-[45vh] divide-y overflow-auto text-xs">
        {error ? <p className="text-destructive">{error}</p> : !tasks ? "Loading…" : !tasks.length ?
          (view === "linked" ? "No task linked to this thread." : `No ${view} tasks.`) :
          tasks.map(task => (
            <div key={task.id} className="flex items-center gap-2 py-2">
              <div className="min-w-0 flex-1"><BeadSummary task={task} /></div>
              {reserved === false && thread.beadId !== task.id && <Button size="xs" variant="outline" disabled={saving} onClick={() => link(task.id)}>
                {thread.beadId ? "Replace link" : "Link"}
              </Button>}
            </div>
          ))}
      </div>
      <div className="flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">{thread.beadId ? "Linked to " + thread.beadId : "Linking a task doesn’t claim it."}</span>
        {reserved && thread.beadId && <span className="shrink-0">Goal assignment</span>}
        {reserved === false && thread.beadId && <Button size="xs" variant="ghost" disabled={saving} onClick={() => link(null)}>Unlink</Button>}
      </div>
    </>
  );
}

export function BeadSummary({ task }: { task: Bead }) {
  return <div className="space-y-1 wrap-anywhere">
    <div className="font-medium">{task.title}</div>
    <div className="text-xs text-muted-foreground">
      {task.id} · {task.status}{task.priority != null && ` · P${task.priority}`}{task.assignee && ` · ${task.assignee}`}
      {!!task.blocked_by?.length && <div>Blocked by {task.blocked_by.join(", ")}</div>}
      {task.dependencies?.filter(d => d.dependency_type === "blocks").map(d =>
        <div key={d.id}>Depends on {d.id}{d.status && ` · ${d.status}`}</div>)}
    </div>
  </div>;
}
