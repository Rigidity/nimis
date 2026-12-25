import { useContext, useEffect, useRef, useState } from "react";
import { ChevronLeft, Plus, RefreshCw, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { type Bead, type BeadEdit, type BeadList, hasBeads, type Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "./OptionSelect";
import { TaskList } from "./TaskList";
import { ThreadChip, ThreadNavContext } from "./ThreadRefs";
import { drafts, newBeadDraftKey, openDraftKey } from "./drafts";
import { errorText, showError } from "./errors";
import { useKeptForm } from "./keptForm";

import { BeadSummary } from "./Beads";

const NEW_BEAD = { title: "", priority: 2 };

export function ProjectBeads({ project, settings, start }: { start: (id: string) => void; project: Project; settings: () => void }) {
  const [view, setView] = useState<BeadList>("recent");
  const [tasks, setTasks] = useState<Bead[]>();
  const newKey = newBeadDraftKey(project.id);
  // A new task left half typed is still open when the user comes back to the page.
  const [selected, show] = useState<string | undefined>(() => project.beads === "write" && drafts.get(openDraftKey(newKey)) && drafts.get(newKey) ? "new" : undefined);
  const select = (id: string | undefined) => {
    drafts.save(openDraftKey(newKey), { text: id === "new" ? "new" : "" });
    show(id);
  };
  const [detail, setDetail] = useState<Bead>();
  const [refresh, reload] = useState(0);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const enabled = hasBeads(project);
  const write = project.beads === "write";
  // The keyboard keeps its place: on Back while a task is open, then on that task in the list, or New task.
  // If the list doesn't have the task any more, it goes to the list's tab.
  const back = useRef<HTMLButtonElement>(null);
  const tab = useRef<HTMLButtonElement>(null);
  const opened = useRef<string>(undefined);
  useEffect(() => {
    let active = true;
    setError("");
    setTasks(undefined);
    setDetail(undefined);
    if (!enabled || selected === "new") return;
    const fail = (err: unknown) => { if (active) setError(errorText(err)); };
    if (selected) window.nimis.projectBead(project.id, selected).then(task => { if (active) setDetail(task); }, fail);
    else window.nimis.projectBeads(project.id, view).then(rows => { if (active) setTasks(rows); }, fail);
    return () => { active = false; };
  }, [project.id, enabled, selected, view, refresh]);
  useEffect(() => {
    const from = opened.current;
    // Going back loads the list again, so its rows come later.
    if (!selected && (!from || (from !== "new" && !tasks && !error))) return;
    opened.current = selected;
    if (document.activeElement !== document.body) return;
    if (selected) back.current?.focus();
    else (document.getElementById(`bead-${from}`) ?? tab.current)?.focus();
  }, [selected, detail, tasks, error]);
  const rows = tasks?.filter(t => [t.title, t.id, t.assignee].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return <>
    <div className="flex flex-wrap items-center gap-1">
      {selected ? <Button ref={back} size="sm" variant="ghost" onClick={() => { setError(""); select(undefined); }}><ChevronLeft />Back to list</Button> :
        enabled && (["recent", "ready", "blocked"] as const).map(name =>
          <Button key={name} ref={view === name ? tab : undefined} size="sm" className="capitalize" aria-pressed={view === name}
            variant={view === name ? "secondary" : "ghost"} onClick={() => setView(name)}>{name}</Button>)}
      <div className="ml-auto flex gap-1">
        {!selected && write && <Button id="bead-new" size="sm" onClick={() => select("new")}><Plus />New task</Button>}
        {enabled && selected !== "new" && <Button size="icon-sm" variant="ghost" aria-label="Refresh tasks" onClick={() => reload(n => n + 1)}><RefreshCw /></Button>}
        <Button size="icon-sm" variant="ghost" aria-label="Task settings" onClick={settings}><SlidersHorizontal /></Button>
      </div>
    </div>
    {!enabled ? <p>Enable Beads in project settings to browse tasks.</p> :
      error ? <p role="alert" className="text-destructive wrap-anywhere">{error}</p> :
      selected === "new" || (selected && detail?.id === selected) ?
        <Task start={start} key={selected} project={project} task={selected === "new" ? undefined : detail}
          saved={id => { select(id); reload(n => n + 1); }} /> :
      selected ? <p>Loading…</p> :
      <TaskList search={{ value: filter, onChange: setFilter, label: "Filter tasks", placeholder: "Filter by title, ID or assignee" }}
        rows={rows} empty={filter ? "No matching tasks." : "No " + view + " tasks."}
        footer={rows && <>{filter ? rows.length + " matching" : rows.length + (rows.length === 1 ? " task" : " tasks")} · Up to 50 per list</>}>
        {task => <button key={task.id} id={`bead-${task.id}`} className="p-4 text-left hover:bg-muted" onClick={() => select(task.id)}><BeadSummary task={task} /></button>}
      </TaskList>}
  </>;
}

function Task({ project, task, saved, start }: { start: (id: string) => void; project: Project; task?: Bead; saved: (id: string) => void }) {
  const [edited, setEdited] = useState({ title: task?.title ?? "", priority: task?.priority ?? 2 });
  const kept = useKeptForm(newBeadDraftKey(project.id), NEW_BEAD);
  const fields = task ? edited : kept.form;
  const change = (update: Partial<typeof fields>) => (task ? setEdited((f) => ({ ...f, ...update })) : kept.change(update));
  const { title, priority } = fields;
  const [closing, setClosing] = useState(false);
  const [running, setBusy] = useState(false);
  // Its save can still be on its way from before the page was left.
  const busy = running || (!task && kept.saving);
  const [error, setError] = useState("");
  const [thread, setThread] = useState("choose");
  const { threads } = useContext(ThreadNavContext);
  const candidates = threads.filter(t => t.projectId === project.id && !t.assistant && t.settledAt === null);
  const options = candidates.filter(t => !t.beadId).map(t => ({ value: t.id, label: t.title }));
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const dirty = !task || title !== task.title || priority !== (task.priority ?? 2);
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    // Someone who has left the page is told in a toast.
    catch (err) { if (active.current) setError(errorText(err)); else showError(err); }
    finally { setBusy(false); }
  }
  const save = (edit: BeadEdit) => run(async () => {
    const send = () => window.nimis.editBead(project.id, edit);
    if (edit.action === "create") {
      await kept.save(send, ({ id }) => { if (active.current) saved(id); else toast.success(`Created ${id}.`); });
    } else {
      const { id } = await send();
      if (active.current) saved(id);
    }
  });
  return <Card className="gap-4 p-4">
    {task ? <>
      <BeadSummary task={task} />
      {task.description && <p className="whitespace-pre-wrap wrap-anywhere">{task.description}</p>}
      {task.acceptance_criteria && <p className="whitespace-pre-wrap wrap-anywhere">Acceptance criteria · {task.acceptance_criteria}</p>}
    </> : <strong>New task</strong>}
    {project.beads === "write" && (!task || (task.status !== "closed" && task.revision)) &&
      (closing && task?.revision ? <div className="space-y-3">
        <p>Close {task.id} in Beads? Linked threads will stay open.</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setClosing(false)}>Cancel</Button>
          <Button size="sm" disabled={busy} onClick={() => save({ action: "close", id: task.id, revision: task.revision!, digest: task.digest! })}>Confirm close</Button>
        </div>
      </div> : <>
        <label className="space-y-1">Title<Input disabled={busy} maxLength={300} value={title} onChange={e => change({ title: e.target.value })} /></label>
        <OptionSelect label="Priority" value={String(priority)} onChange={p => change({ priority: Number(p) })} disabled={busy}
          options={["Critical", "High", "Normal", "Low", "Backlog"].map((label,i) => ({ value: String(i), label: "P" + i + " · " + label }))} />
        <div className="flex flex-wrap justify-between gap-2">
          <Button size="sm" disabled={!dirty || busy || !title.trim()} onClick={() => save(task
            ? { action: "edit", id: task.id, revision: task.revision!, ...fields }
            : { action: "create", ...fields })}>{task ? "Save task" : "Create task"}</Button>
          {task?.digest && <Button size="sm" variant="outline" disabled={busy || dirty} onClick={() => setClosing(true)}>Close task</Button>}
        </div>
      </>)}
    {task && <div className="space-y-2 border-t pt-3">
      {project.beads === "write" && task.status === "open" && !task.assignee &&
        <Button size="sm" disabled={busy || dirty || closing} onClick={() => start(task.id)}>New thread for {task.id}</Button>}
      <p className="text-xs text-muted-foreground">Linked threads · Links never claim or start work.</p>
      {candidates.filter(t => t.beadId === task.id).map(t => <ThreadChip key={t.id} threadId={t.id} />)}
      {!!options.length && <div className="flex gap-2">
        <div className="min-w-0 flex-1"><OptionSelect label="Unlinked thread" value={thread} disabled={busy} onChange={setThread}
          options={[{ value: "choose", label: "Choose an unlinked thread" }, ...options]} /></div>
        <Button size="sm" variant="outline" disabled={busy || !options.some(o => o.value === thread)}
          onClick={() => run(async () => { await window.nimis.linkBead(thread, task.id, project.id); setThread("choose"); })}>Link</Button>
      </div>}
    </div>}
    {error && <p className="wrap-anywhere text-destructive" role="alert">{error}</p>}
  </Card>;
}
