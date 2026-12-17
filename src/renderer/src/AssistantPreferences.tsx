import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { MAX_PREFERENCES, MAX_PREFERENCE_LENGTH, type AssistantPreferences, type PreferenceChange } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { errorText, showError } from "./errors";

// Indexes are meaningful only at a particular revision. Keep that revision with
// an outstanding edit even if Settings is closed and reopened.
type PreferenceEdit = { index: number; text: string; revision: { value: number } };
const drafts = new Map<string, Autosave<{ item: PreferenceEdit }>>();

export function AssistantPreferencesCard({ assistantId, threadId }: { assistantId?: string; threadId?: string }) {
  const key = threadId ?? "setup";
  const edits = drafts.get(key) ?? new Autosave<{ item: PreferenceEdit }>(showError);
  drafts.set(key, edits);
  const { patch, pending, errors } = useEdits(edits);
  const revision = useRef(patch.item?.revision ?? { value: 0 });
  const [list, setList] = useState<AssistantPreferences>();
  // A recovery read can finish after a newer explicit Add or Delete.
  const applyList = (value: AssistantPreferences) =>
    setList(current => current && current.revision > value.revision ? current : value);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<number | "new" | null>(patch.item?.index ?? null);
  const [draft, setDraft] = useState(patch.item?.text ?? "");
  const [removal, setRemoving] = useState<{ index: number; revision: number } | null>(null);
  const removing = removal && removal.revision === list?.revision ? removal.index : null;
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const refresh = () => window.nimis.getAssistantPreferences(...(assistantId ? [assistantId] : [])).then(
      value => { if (active) applyList(value); },
      err => { if (active) setError(errorText(err)); },
    );
    if (!list || (!pending && editing === null)) void refresh();
    const off = window.nimis.onEvent(event => {
      if (typeof editing !== "number" && (event.type === "resync" || (event.type === "assistant-settings-changed" && event.threadId === threadId))) void refresh();
    });
    return () => { active = false; off(); };
  }, [pending, editing, assistantId, threadId]);

  async function save(change: PreferenceChange) {
    if (!list || busy) return;
    setBusy(true);
    try {
      applyList(await window.nimis.changeAssistantPreference(list.revision, change, ...(assistantId ? [assistantId] : [])));
      setEditing(null);
      setRemoving(null);
      setDraft("");
    } catch (err) {
      showError(err);
      // Keep the draft and refresh its base revision if another client saved first.
      if (change.action === "add") {
        await window.nimis.getAssistantPreferences(...(assistantId ? [assistantId] : [])).then(applyList, showError);
      }
    } finally {
      setBusy(false);
    }
  }

  const changeText = (text: string) => {
    setDraft(text);
    if (!list || typeof editing !== "number") return;
    const item = { index: editing, text, revision: revision.current };
    edits.edit({}, "item", item, async ({ item }) => {
      if (!item || !item.text.trim()) throw new Error("Enter a preference or delete it from the list.");
      const next = await window.nimis.changeAssistantPreference(item.revision.value, { action: "edit", index: item.index, text: item.text }, ...(assistantId ? [assistantId] : []));
      item.revision.value = next.revision;
      applyList(next);
    });
  };

  const idle = editing === null && removing === null;
  const editor = editing !== null && (
    <div className="space-y-2">
      <Textarea autoFocus aria-label="Preference" maxLength={MAX_PREFERENCE_LENGTH} placeholder="For example, lead with the review findings."
        value={draft} onChange={event => changeText(event.target.value)} disabled={busy} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">{draft.length}/{MAX_PREFERENCE_LENGTH}</span>
        {editing === "new" ? <>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
          <Button size="sm" disabled={busy || !draft.trim()} onClick={() => void save({ action: "add", text: draft })}>Add</Button>
        </> : <>
          <AutosaveStatus queue={edits} />
          {!!errors.length && <Button size="sm" variant="outline" onClick={() => {
            edits.takeFailed();
            setEditing("new");
            void window.nimis.getAssistantPreferences(...(assistantId ? [assistantId] : [])).then(applyList, showError);
          }}>Keep as new</Button>}
          <Button size="sm" disabled={pending || !!errors.length} onClick={() => setEditing(null)}>Done</Button>
        </>}
      </div>
    </div>
  );

  return (
    <Card className="gap-3 px-4.5 py-4 text-sm">
      <div className="space-y-1">
        <h3 className="font-medium">Personal preferences</h3>
        <p className="text-xs text-muted-foreground">Applies across this assistant’s sessions</p>
      </div>
      <p className="text-muted-foreground">
        These guide the assistant from its next message. Current instructions take priority. Preferences never grant permission.
        Older Markdown notes stay separate. Add any preferences you want to keep here.
      </p>
      {!list ? <p>{error || "Loading…"}</p> : (
        <>
          {list.items.map((item, index) => (
            <div key={index} className="space-y-2 border-t pt-3">
              {editing === index ? editor : (
                <>
                  <p className="whitespace-pre-wrap wrap-anywhere">{item}</p>
                  {removing === index ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="sm" variant="destructive" disabled={busy} onClick={() => void save({ action: "delete", index })}>Confirm deletion</Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(null)}>Cancel</Button>
                    </div>
                  ) : idle && (
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" onClick={() => { revision.current = { value: list.revision }; setEditing(index); setDraft(item); }}>Edit</Button>
                      <Button size="sm" variant="ghost" onClick={() => setRemoving({ index, revision: list.revision })}>Delete</Button>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
          {(editing === "new" || (typeof editing === "number" && editing >= list.items.length)) && editor}
          {idle && (list.items.length < MAX_PREFERENCES ?
            <Button size="sm" variant="outline" className="self-start" onClick={() => { setEditing("new"); setDraft(""); }}><Plus /> Add preference</Button>
            : <p>All {MAX_PREFERENCES} preferences are in use.</p>)}
        </>
      )}
    </Card>
  );
}
