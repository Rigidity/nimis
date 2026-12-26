import { NO_PROJECT } from "@shared/types";
import { Autosave, useEdits } from "./settingsDraft";
import { AssistantPreferences, hasPreferenceDraft } from "./AssistantPreferences";
import { useNow } from "./time";
import { AutosaveStatus } from "./AutosaveStatus";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, MessageSquare, Plus } from "lucide-react";
import { expired, sameOwner, type Memory, type MemoryOwner, type MemoryChange, type MemoryEntry, type Note } from "@shared/memory";
import { ThreadNavContext } from "./ThreadRefs";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { errorText, showError } from "./errors";

type Draft = { id: string | null; note: Note; owner: MemoryOwner; revision?: { version: string } };
type NoteEdit = Required<Draft> & { id: string };
const drafts = new Map<string, Autosave<{ item: NoteEdit }>>();
const select = "h-9 min-w-0 w-full rounded-md border bg-background px-2 text-sm";
const sections = ["Notes", "Preferences", "Files"] as const;

export function AssistantMemory({ assistantId, threadId, openThread, inSettings }: { assistantId: string; threadId: string; openThread: (id: string) => void; inSettings?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      {inSettings ? <DialogTrigger asChild><Button variant="outline" size="sm" aria-label="Open memory"><BookOpen />Open</Button></DialogTrigger>
        : <DialogTrigger className="no-drag flex items-center gap-1.5 font-medium text-foreground hover:underline"><BookOpen />Memory</DialogTrigger>}
      <DialogContent aria-busy={busy} showCloseButton={!busy} className="flex max-h-[92dvh] min-w-0 flex-col gap-3 p-4 sm:max-w-2xl sm:p-6">
        <DialogTitle>Assistant memory</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          Notes give the assistant context, and preferences say how you like it to work. Neither assigns work or grants permission.
        </DialogDescription>
        <Notebook assistantId={assistantId} threadId={threadId} busy={busy} setBusy={setBusy} openThread={id => { setOpen(false); openThread(id); }} />
      </DialogContent>
    </Dialog>
  );
}

function Notebook({ assistantId, threadId, busy, setBusy, openThread }: { assistantId: string; threadId: string; busy: boolean; setBusy: (value: boolean) => void; openThread: (id: string) => void }) {
  const noteEdits = drafts.get(assistantId) ?? new Autosave<{ item: NoteEdit }>(showError);
  drafts.set(assistantId, noteEdits);
  const { threads, projects: allProjects } = useContext(ThreadNavContext);
  const projects = useMemo(() => {
    const visible = allProjects.filter(p => !p.assistant && p.id !== NO_PROJECT);
    const counts = new Map<string, number>();
    for (const p of visible) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    return new Map(visible.map(p => [p.id, counts.get(p.name) === 1 ? p.name : `${p.name} · ${p.path}`]));
  }, [allProjects]);
  const [memory, setMemory] = useState<Memory>();
  const now = useNow(!!memory?.entries.some(e => e.note?.expiresOn), 30_000);
  const [error, setError] = useState("");
  const [section, setSection] = useState<typeof sections[number]>(() => !noteEdits.get().patch.item && hasPreferenceDraft(threadId) ? "Preferences" : "Notes");
  const [filter, setFilter] = useState("");
  const scope = projects.has(filter) ? filter : "";
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(50);
  const { patch, pending, errors } = useEdits(noteEdits);
  const [draft, setDraft] = useState<Draft | undefined>(patch.item);
  const [confirmation, setConfirm] = useState<{ id: string; version: string } & (
    { action: "restore" | "delete" } | { action: "expiry"; date: string }
  )>();
  const confirm = confirmation?.version === memory?.version ? confirmation : undefined;
  const read = useRef(0);
  const newExpiry = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const request = ++read.current;
    if (!pending || !memory) window.nimis.getAssistantMemory(assistantId, expanded ? "expanded" : undefined).then(value => {
      if (request !== read.current) return;
      if (value.owner.assistantId !== assistantId || value.owner.primaryThreadId !== threadId) {
        setMemory(undefined);
        setError("Assistant changed. Reopen Memory.");
        return;
      }
      setMemory(value);
    }).catch(e => { if (request === read.current) setError(errorText(e)); });
    return () => { read.current++; };
  }, [assistantId, threadId, pending, expanded]);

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
      const expectedOwner = draft?.owner ?? memory.owner;
      const next = await window.nimis.changeAssistantMemory(memory.version, { ...change, expectedOwner }, expectedOwner.assistantId);
      setMemory(next);
      if (change.action === "save") {
        setSection("Notes");
        setQuery("");
        setFilter(change.note.projectId ?? "");
      }
      setConfirm(undefined);
      setDraft(undefined);
      setError("");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  const tabs = sections.map(s => <Button key={s} disabled={busy} size="sm" aria-pressed={section === s} variant={section === s ? "secondary" : "ghost"}
    onClick={() => { setSection(s); setConfirm(undefined); setQuery(""); setFilter(""); }}>
    {s}{s === "Files" && memory && " · " + memory.entries.filter(e => e.source).length}
  </Button>);
  // Kept apart from the notes, so they're here even when those can't be read.
  if (section === "Preferences") return <>
    <div className="flex flex-wrap items-center gap-1">{tabs}</div>
    <AssistantPreferences assistantId={assistantId} threadId={threadId} busy={busy} setBusy={setBusy} />
  </>;
  if (!memory) return <><div className="flex flex-wrap items-center gap-1">{tabs}</div><p>{error || "Loading memory…"}</p></>;
  const projectName = (id?: string | null) => !id ? "General" : projects.get(id) ?? "Missing project";
  const projectOptions = Array.from(projects, ([id, label]) => <option key={id} value={id}>{label}</option>);
  const alert = error && <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (draft) {
    const { note, id, revision, owner } = draft;
    const existing = id && revision;
    if (!sameOwner(owner, memory.owner)) {
      const samePrimary = owner.assistantId === memory.owner.assistantId &&
        owner.primaryThreadId === memory.owner.primaryThreadId;
      return <div className="space-y-3 overflow-auto text-sm">
        <p role="alert">The assistant context changed. This draft can no longer be saved.
          {samePrimary && " Copy any changes you want to keep before discarding it."}</p>
        {samePrimary && <>
          <Textarea aria-label="Unsaved note" readOnly value={note.text} />
          {note.why && <Textarea aria-label="Unsaved reason" readOnly value={note.why} />}
          {note.when && <p>When · {note.when}</p>}
        </>}
        <Button disabled={pending} onClick={() => { noteEdits.takeFailed(); setDraft(undefined); }}>Discard draft</Button>
      </div>;
    }
    const update = (changes: Partial<Note>) => {
      const edited = { ...note, ...changes };
      setDraft({ id, note: edited, revision, owner });
      if (!id || !revision || !memory.automaticSaving) return;
      const item = { id, note: edited, revision, owner };
      noteEdits.edit({}, "item", item, async ({ item }) => {
        if (!item) return;
        read.current++;
        const next = await window.nimis.changeAssistantMemory(item.revision.version, { action: "autosave", id: item.id, note: item.note, expectedOwner: item.owner }, item.owner.assistantId);
        item.revision.version = next.version;
        setMemory(next);
      });
    };
    const source = memory.entries.find(e => e.id === id)?.source;
    const decision = note.category === "Decisions";
    return (
      <fieldset disabled={busy} className="min-w-0 space-y-3 overflow-y-auto text-sm">
        {source && <p className="wrap-anywhere text-warning">Replaces all of {source.path} in memory, including future file changes. The file stays on disk.
          {(source.text?.length ?? 0) > 16000 && " This file is too long to copy into a note. Enter a replacement of up to 16,000 characters."}</p>}
        {note.category === "Holds" && <p className="text-warning">This legacy note pauses automatic conflict resolution. Changing its links changes which PRs it covers.</p>}
        <label className="block">Project<select className={select} value={note.projectId ?? ""} onChange={e => update({ projectId: e.target.value || null, threadId: null })}>
          <option value="">General</option>{projectOptions}
          {note.projectId && !projects.has(note.projectId) && <option value={note.projectId}>Missing project</option>}
        </select></label>
        <label className="block">Note
          <Textarea autoFocus rows={4} className="max-h-64" value={note.text} maxLength={16000} onChange={e => update({ text: e.target.value })} />
        </label>
        {(decision || note.when || note.why) && <>
          {decision && (!note.when || !note.why.trim()) && <p role="alert" className="text-destructive">Enter both a date and a reason to save this note.</p>}
          <label className="block">When{decision && " (required)"}<Input required={decision} type="date" value={note.when} onChange={e => update({ when: e.target.value })} /></label>
          <label className="block">Why{decision && " (required)"}<Textarea required={decision} value={note.why} maxLength={2000} onChange={e => update({ why: e.target.value })} /></label>
        </>}
        <label className="block">Source conversation<select className={select} value={note.threadId ?? ""} onChange={e => update({ threadId: e.target.value || null })}>
          <option value="">None</option>
          {threads.filter(t => t.assistant ? t.id === memory.owner.primaryThreadId : t.projectId === note.projectId).map(t => <option value={t.id} key={t.id}>{t.title} · {t.id.slice(0, 8)}</option>)}
          {note.threadId && !threadById.has(note.threadId) && <option value={note.threadId}>Missing conversation</option>}
        </select></label>
        {!existing && <label className="block">Stop recall on (optional, 00:00 UTC)
          <Input ref={newExpiry} type="date" value={note.expiresOn ?? ""} onChange={e => update({ expiresOn: e.target.value || undefined })} />
        </label>}
        {existing && note.expiresOn && <p>Recall stops on {note.expiresOn} at 00:00 UTC. Use Expiry in the note list to change it.</p>}
        {alert}
        <div className="flex flex-wrap justify-end gap-2">
          {existing && (memory.automaticSaving || errors.length || pending) ? <>
            <AutosaveStatus queue={noteEdits} />
            {!!errors.length && <Button variant="outline" onClick={() => {
              noteEdits.takeFailed();
              setDraft({ id: null, owner, note: { ...note, category: "Projects" } });
            }}>Keep as new</Button>}
            <Button disabled={pending || !!errors.length} onClick={() => {
              setSection("Notes");
              setQuery("");
              setFilter(note.projectId ?? "");
              setDraft(undefined);
            }}>Done</Button>
          </> : <>
            <Button variant="ghost" onClick={() => { setDraft(undefined); setError(""); }}>Cancel</Button>
            <Button disabled={!note.text.trim()} onClick={() => {
              if (!newExpiry.current || newExpiry.current.reportValidity()) void save({ action: "save", id, note });
            }}>
              {existing ? "Save changes" : source ? "Apply correction" : "Add note"}
            </Button>
          </>}
        </div>
      </fieldset>
    );
  }
  const entries = memory.entries.filter(e =>
    (section === "Files" ? e.source : e.note) &&
    (!scope || e.note?.projectId === scope) &&
    [e.note?.text, e.note?.why, e.note?.when, e.source?.path, e.source?.text, projectName(e.note?.projectId)]
      .some(s => s?.toLowerCase().includes(query.toLowerCase())));
  function edit(entry?: MemoryEntry) {
    setConfirm(undefined);
    setDraft({ id: entry?.id ?? null, owner: memory!.owner, revision: entry?.note ? { version: memory!.version } : undefined, note: entry?.note ?? {
      text: entry?.source?.text && entry.source.text.length <= 16000 ? entry.source.text : "", category: "Projects",
      projectId: scope || null, threadId: null, when: "", why: "",
    } });
  }
  return <>
    <div className="flex flex-wrap items-center gap-1">
      {tabs}
      <label className="ml-auto flex items-center gap-2 text-sm font-medium">
        <Checkbox checked={memory.automaticSaving} disabled={busy || pending || !!errors.length}
          onCheckedChange={value => void save({ action: "automaticSaving", enabled: value === true })} />
        Automatic saving
      </label>
    </div>
    <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
      <p className="text-xs leading-relaxed text-muted-foreground">
        {memory.automaticSaving
          ? "Changes to existing notes save as you type. Nimis asks the assistant to update files before a manual session change."
          : "Save edits manually. Nimis skips the handoff update and asks the assistant to save notes only on request."}
        {" "}This cannot block filesystem tools or stop work already running.
      </p>
      {section === "Files" ? <>
        <p className="text-xs text-muted-foreground">Assistant home · Markdown and text in notes/. Corrections and exclusions apply to entire files in Nimis only.</p>
        <label className="flex items-center gap-2">
          <Checkbox checked={expanded} disabled={busy || pending || !!errors.length} onCheckedChange={value => {
            setConfirm(undefined);
            setError("");
            setLimit(50);
            setMemory(undefined);
            setExpanded(value === true);
          }} />
          Search larger collection (up to 4,096 entries and 8 MiB)
        </label>
        {memory.skipped && <p className="text-xs text-warning">Some entries were skipped because of scan limits, file type, links or access.</p>}
      </> :
        <div className="flex items-center gap-2">
          <select aria-label="Filter project" className={select} value={scope} onChange={e => setFilter(e.target.value)}>
            <option value="">All projects</option>{projectOptions}
          </select>
          <Button size="sm" disabled={busy} onClick={() => edit()}><Plus />Add note</Button>
        </div>}
      <Input aria-label="Search notes" placeholder={section === "Files" ? "Search files" : "Search notes"} value={query} onChange={e => { setQuery(e.target.value); setLimit(50); }} />
      {alert}
      {!entries.length && <div className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
        {scope || query ? "No matching notes." : section === "Files" ? "No readable files." : "No notes yet. Explore Files for existing assistant notes."}
      </div>}
      {entries.slice(0, limit).map(entry => {
        const { id, note, source } = entry;
        const excluded = source?.overridden && !note;
        const links = (linksByEntry.get(id) ?? []).flatMap(key => threadById.get(key) ?? []);
        return <article key={id} className="space-y-2 rounded-lg border p-3 [overflow-wrap:anywhere]">
          <div className="text-xs font-medium text-muted-foreground">
            {note && [projectName(note.projectId), note.when].filter(Boolean).join(" · ")}
            {note?.expiresOn && <span className={expired(note, now) ? "text-warning" : ""}> · {expired(note, now) ? "Expired" : "Expires"} {note.expiresOn} at 00:00 UTC</span>}
            {source && <div>{source.path}{excluded ? " · Excluded" : source.overridden ? " · Corrected" : ""}</div>}
          </div>
          {note?.category === "Holds" && <p className="text-warning">Pauses automatic conflict resolution</p>}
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
            {confirm?.id === id && confirm.action === "expiry" && note ? <>
              <label className="w-full text-sm">Stop recall on (00:00 UTC)
                <Input type="date" autoFocus disabled={busy} value={confirm.date} onChange={e => setConfirm({ ...confirm, date: e.target.value })} />
              </label>
              <p className="w-full text-xs text-muted-foreground">
                The note stays here for editing. Original files and chat history remain.
                {source && " The source stays excluded until you restore it."}
                {note.category === "Holds" && " Expiry leaves the conflict pause in place."}
              </p>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
              {note.expiresOn && <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ action: "expiry", id, expiresOn: null })}>Remove expiry</Button>}
              <Button size="sm" disabled={busy || !confirm.date} onClick={() => save({ action: "expiry", id, expiresOn: confirm.date })}>Set expiry</Button>
            </> : confirm?.id === id && confirm.action !== "expiry" ? <>
              {note?.category === "Holds" && <p className="w-full text-warning">This removes the pause on automatic conflict resolution from this note.</p>}
              <p className="w-full">{confirm.action === "restore" ? "Discard the override and allow current and future files at this path back into memory?" : source ? "Discard any correction and exclude this entire file, including future changes?" : "Forget this note starting with the next recall?"}</p>
              <p className="w-full text-xs text-muted-foreground">Original files, Git history, past chats and provider records remain. This cannot remove context already sent.</p>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
              <Button size="sm" disabled={busy} onClick={() => save({ action: confirm.action, id })}>Confirm</Button>
            </> : <>
              {note && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ action: "expiry", id, date: note.expiresOn ?? "", version: memory.version })}>Expiry</Button>}
              {source?.overridden && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ action: "restore", id, version: memory.version })}>{source.text === undefined ? "Forget override" : "Restore file"}</Button>}
              {!excluded && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ action: "delete", id, version: memory.version })}>{source ? "Exclude" : "Forget"}</Button>}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => edit(entry)}>{source && !note ? "Correct" : "Edit"}</Button>
            </>}
          </div>
        </article>;
      })}
      {entries.length > limit && <Button variant="outline" size="sm" onClick={() => setLimit(limit + 50)}>
        Show more ({entries.length - limit} remaining)
      </Button>}
    </div>
  </>;
}
