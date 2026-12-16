import { NO_PROJECT } from "@shared/types";
import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, MessageSquare, Plus } from "lucide-react";
import { categories, type Memory, type MemoryChange, type MemoryEntry, type Note } from "@shared/memory";
import { ThreadNavContext } from "./ThreadRefs";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AssistantPreferencesCard } from "./AssistantPreferences";
import { errorText, showError } from "./errors";

type NoteEdit = { id: string; note: Note; revision: { version: string } };
const noteEdits = new Autosave<{ item: NoteEdit }>(showError);
const select = "h-9 min-w-0 w-full rounded-md border bg-background px-2 text-sm";
const sections = [...categories, "Files", "Preferences"] as const;

export function AssistantMemory({ openThread, showPreferences = true }: { showPreferences?: boolean; openThread: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      <DialogTrigger className="no-drag flex items-center gap-1.5 font-medium text-foreground hover:underline">
        <BookOpen />Memory
      </DialogTrigger>
      <DialogContent aria-busy={busy} showCloseButton={!busy} className="flex max-h-[92dvh] min-w-0 flex-col gap-3 p-4 sm:max-w-2xl sm:p-6">
        <DialogTitle>Assistant memory</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          Context for the next assistant turn. Notes cannot grant permission, change live work or lift a hold.
        </DialogDescription>
        <Notebook showPreferences={showPreferences} busy={busy} setBusy={setBusy} openThread={id => { setOpen(false); openThread(id); }} />
      </DialogContent>
    </Dialog>
  );
}

function Notebook({ busy, setBusy, openThread, showPreferences }: { showPreferences: boolean; busy: boolean; setBusy: (value: boolean) => void; openThread: (id: string) => void }) {
  const { threads, projects: allProjects } = useContext(ThreadNavContext);
  const projects = useMemo(() => {
    const visible = allProjects.filter(p => !p.assistant && p.id !== NO_PROJECT);
    const counts = new Map<string, number>();
    for (const p of visible) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    return new Map(visible.map(p => [p.id, counts.get(p.name) === 1 ? p.name : `${p.name} · ${p.path}`]));
  }, [allProjects]);
  const [memory, setMemory] = useState<Memory>();
  const [error, setError] = useState("");
  const [section, setSection] = useState<typeof sections[number]>("Projects");
  const [filter, setFilter] = useState("");
  const scope = projects.has(filter) ? filter : "";
  const [query, setQuery] = useState("");
  const { patch, pending, errors } = useEdits(noteEdits);
  const [draft, setDraft] = useState<{ id: string | null; note: Note; revision?: { version: string } } | undefined>(patch.item);
  const [confirmation, setConfirm] = useState<{ id: string; action: "restore" | "delete"; version: string }>();
  const confirm = confirmation?.version === memory?.version ? confirmation : undefined;
  const read = useRef(0);

  useEffect(() => {
    const request = ++read.current;
    if (!pending || !memory) window.nimis.getAssistantMemory().then(value => { if (request === read.current) setMemory(value); })
      .catch(e => { if (request === read.current) setError(errorText(e)); });
    return () => { read.current++; };
  }, [pending]);

  const threadById = useMemo(() => new Map(threads.map(t => [t.id, t])), [threads]);
  const linksByEntry = useMemo(() => new Map(memory?.entries.map(({ id, note, source }) => {
    const text = note?.text ?? (source?.overridden ? "" : source?.text ?? "");
    const ids = new Set(text.toLowerCase().match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/g));
    if (note?.threadId) ids.add(note.threadId);
    return [id, [...ids]] as const;
  })), [memory]);

  async function save(change: MemoryChange) {
    if (!memory || busy) return;
    read.current++;
    setBusy(true);
    try {
      const next = await window.nimis.changeAssistantMemory(memory.version, change);
      setMemory(next);
      if (change.action === "save") {
        setSection(change.note.category);
        setQuery("");
        setFilter(change.note.projectId ?? "");
      }
      setConfirm(undefined);
      setDraft(undefined);
      setError("");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  if (!memory) return <p>{error || "Loading memory…"}</p>;
  const projectName = (id?: string | null) => !id ? "General" : projects.get(id) ?? "Missing project";
  const projectOptions = Array.from(projects, ([id, label]) => <option key={id} value={id}>{label}</option>);
  const alert = error && <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (draft) {
    const { note, id, revision } = draft;
    const existing = id && revision;
    const update = (changes: Partial<Note>) => {
      const edited = { ...note, ...changes };
      setDraft({ id, note: edited, revision });
      if (!id || !revision) return;
      const item = { id, note: edited, revision };
      noteEdits.edit({}, "item", item, async ({ item }) => {
        if (!item) return;
        read.current++;
        const next = await window.nimis.changeAssistantMemory(item.revision.version, { action: "save", id: item.id, note: item.note });
        item.revision.version = next.version;
        setMemory(next);
      });
    };
    const source = memory.entries.find(e => e.id === id)?.source;
    const decision = note.category === "Decisions";
    return (
      <fieldset disabled={busy} className="min-w-0 space-y-3 overflow-y-auto text-sm">
        {source && <p className="wrap-anywhere text-warning">Replaces all of {source.path} in memory, including future file changes. The file stays on disk.</p>}
        <div className="grid grid-cols-2 gap-2">
          <label>Category<select className={select} value={note.category} onChange={e => update({ category: e.target.value as Note["category"] })}>
            {categories.map(c => <option key={c}>{c}</option>)}
          </select></label>
          <label>Project<select className={select} value={note.projectId ?? ""} onChange={e => update({ projectId: e.target.value || null, threadId: null })}>
            <option value="">General</option>{projectOptions}
            {note.projectId && !projects.has(note.projectId) && <option value={note.projectId}>Missing project</option>}
          </select></label>
        </div>
        <label className="block">{decision ? "What was decided" : "Note"}
          <Textarea autoFocus rows={4} className="max-h-64" value={note.text} maxLength={16000} onChange={e => update({ text: e.target.value })} />
        </label>
        {(decision || note.when || note.why) && <>
          <label className="block">When<Input type="date" value={note.when} onChange={e => update({ when: e.target.value })} /></label>
          <label className="block">Why<Textarea value={note.why} maxLength={2000} onChange={e => update({ why: e.target.value })} /></label>
        </>}
        <label className="block">Source conversation<select className={select} value={note.threadId ?? ""} onChange={e => update({ threadId: e.target.value || null })}>
          <option value="">None</option>
          {threads.filter(t => t.assistant || t.projectId === note.projectId).map(t => <option value={t.id} key={t.id}>{t.title} · {t.id.slice(0, 8)}</option>)}
          {note.threadId && !threadById.has(note.threadId) && <option value={note.threadId}>Missing conversation</option>}
        </select></label>
        {alert}
        <div className="flex flex-wrap justify-end gap-2">
          {existing ? <>
            <AutosaveStatus queue={noteEdits} />
            {!!errors.length && <Button variant="outline" onClick={() => {
              noteEdits.takeFailed();
              setDraft({ id: null, note });
            }}>Keep as new</Button>}
            <Button disabled={pending || !!errors.length} onClick={() => {
              setSection(note.category);
              setQuery("");
              setFilter(note.projectId ?? "");
              setDraft(undefined);
            }}>Done</Button>
          </> : <>
            <Button variant="ghost" onClick={() => { setDraft(undefined); setError(""); }}>Cancel</Button>
            <Button disabled={!note.text.trim() || (decision && (!note.when || !note.why.trim()))} onClick={() => save({ action: "save", id, note })}>
              {source ? "Apply correction" : "Add note"}
            </Button>
          </>}
        </div>
      </fieldset>
    );
  }
  const entries = memory.entries.filter(e =>
    (section === "Files" ? e.source : e.note?.category === section) &&
    (!scope || e.note?.projectId === scope) &&
    [e.note?.text, e.note?.why, e.note?.when, e.source?.path, e.source?.text, projectName(e.note?.projectId)]
      .some(s => s?.toLowerCase().includes(query.toLowerCase())));
  function edit(entry?: MemoryEntry) {
    setDraft({ id: entry?.id ?? null, revision: entry?.note ? { version: memory!.version } : undefined, note: entry?.note ?? {
      text: entry?.source?.text ?? "", category: section === "Files" || section === "Preferences" ? "Projects" : section,
      projectId: scope || null, threadId: null, when: "", why: "",
    } });
  }
  return <>
    <div className="flex flex-wrap gap-1">
      {sections.filter(s => showPreferences || s !== "Preferences").map(s => <Button key={s} disabled={busy} size="sm" aria-pressed={section === s} variant={section === s ? "secondary" : "ghost"}
        onClick={() => { setSection(s); setConfirm(undefined); setQuery(""); setFilter(""); }}>
        {s}{s === "Files" && " · " + memory.entries.filter(e => e.source).length}
      </Button>)}
    </div>
    <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
      {section === "Preferences" ? <AssistantPreferencesCard onBusy={setBusy} /> : <>
        {section === "Files" ? <p className="text-xs text-muted-foreground">Assistant home · Markdown and text in notes/. Corrections and exclusions apply to entire files in Nimis only. {memory.skipped && "Some files were skipped (unsupported, linked, large or inaccessible)."}</p> :
          <div className="flex items-center gap-2">
            <select aria-label="Filter project" className={select} value={scope} onChange={e => setFilter(e.target.value)}>
              <option value="">All projects</option>{projectOptions}
            </select>
            <Button size="sm" disabled={busy} onClick={() => edit()}><Plus />Add note</Button>
          </div>}
        <Input aria-label="Search notes" placeholder="Search this section" value={query} onChange={e => setQuery(e.target.value)} />
        {alert}
        {!entries.length && <div className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
          {scope || query ? "No matching notes." : section === "Files" ? "No readable files." : "No notes yet. Explore Files for existing assistant notes."}
        </div>}
        {entries.map(entry => {
          const { id, note, source } = entry;
          const excluded = source?.overridden && !note;
          const links = (linksByEntry.get(id) ?? []).flatMap(key => threadById.get(key) ?? []);
          return <article key={id} className="space-y-2 rounded-lg border p-3 [overflow-wrap:anywhere]">
            <div className="text-xs font-medium text-muted-foreground">
              {note && [projectName(note.projectId), note.category, note.when].filter(Boolean).join(" · ")}
              {source && <div>{source.path}{excluded ? " · Excluded" : source.overridden ? " · Corrected" : ""}</div>}
            </div>
            {source?.changed && <p className="text-warning">Source changed or unavailable. The saved override still applies.</p>}
            {note && <p className="whitespace-pre-wrap">{note.text}</p>}
            {note?.why && <p className="whitespace-pre-wrap text-muted-foreground">Why · {note.why}</p>}
            {source?.text !== undefined && <Dialog>
              <DialogTrigger className="underline">View file</DialogTrigger>
              <DialogContent className="max-h-[85dvh] overflow-auto">
                <DialogTitle>Source file</DialogTitle>
                <DialogDescription className="wrap-anywhere">{source.path}</DialogDescription>
                <p className="whitespace-pre-wrap wrap-anywhere">{source.text}</p>
              </DialogContent>
            </Dialog>}
            {note?.threadId && !threadById.has(note.threadId) && <p>Conversation unavailable</p>}
            {links.map(t => <button disabled={busy} key={t.id} onClick={() => openThread(t.id)} className="flex items-center gap-1 text-left text-xs text-info hover:underline"><MessageSquare className="size-3 shrink-0" />{t.title} · {t.status}</button>)}
            <div className="flex flex-wrap items-center justify-end gap-1">
              {confirm?.id === id ? <>
                <p className="w-full">{confirm.action === "restore" ? "Discard the override and allow current and future files at this path back into memory?" : source ? "Discard any correction and exclude this entire file, including future changes?" : "Delete this note?"}</p>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
                <Button size="sm" disabled={busy} onClick={() => save({ action: confirm.action, id })}>Confirm</Button>
              </> : <>
                {source?.overridden && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ action: "restore", id, version: memory.version })}>{source.text === undefined ? "Forget override" : "Restore file"}</Button>}
                {!excluded && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ action: "delete", id, version: memory.version })}>{source ? "Exclude" : "Delete"}</Button>}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => edit(entry)}>{source && !note ? "Correct" : "Edit"}</Button>
              </>}
            </div>
          </article>;
        })}
      </>}
    </div>
  </>;
}
