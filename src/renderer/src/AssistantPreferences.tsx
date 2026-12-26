import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { MAX_PREFERENCES, MAX_PREFERENCE_LENGTH, type AssistantPreferences as Preferences, type PreferenceChange } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { errorText, showError } from "./errors";

// Indexes are meaningful only at a particular revision. Keep that revision with
// an outstanding edit even if Memory is closed and reopened.
type PreferenceEdit = { index: number; text: string; revision: { value: number } };
const drafts = new Map<string, Autosave<{ item: PreferenceEdit }>>();
/** New preferences not added yet, by thread, so that switching tabs or closing Memory keeps them. */
const unadded = new Map<string, string>();

/** Whether a preference is still being written, so Memory opens on it. */
export const hasPreferenceDraft = (threadId: string) => unadded.has(threadId) || !!drafts.get(threadId)?.get().patch.item;

/** The Preferences section of the assistant's Memory. */
export function AssistantPreferences({ assistantId, threadId, busy, setBusy }: { assistantId: string; threadId: string; busy: boolean; setBusy: (value: boolean) => void }) {
  const edits = drafts.get(threadId) ?? new Autosave<{ item: PreferenceEdit }>(showError);
  drafts.set(threadId, edits);
  const { patch, pending, errors } = useEdits(edits);
  const revision = useRef(patch.item?.revision ?? { value: 0 });
  const [list, setList] = useState<Preferences>();
  // A recovery read can finish after a newer explicit Add or Delete.
  const applyList = (value: Preferences) =>
    setList(current => current && current.revision > value.revision ? current : value);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<number | "new" | null>(patch.item?.index ?? (unadded.has(threadId) ? "new" : null));
  const [draft, setDraft] = useState(patch.item?.text ?? unadded.get(threadId) ?? "");
  const [removal, setRemoving] = useState<{ index: number; revision: number } | null>(null);
  const removing = removal && removal.revision === list?.revision ? removal.index : null;

  useEffect(() => {
    let active = true;
    const refresh = () => window.nimis.getAssistantPreferences(assistantId).then(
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
      applyList(await window.nimis.changeAssistantPreference(list.revision, change, assistantId));
      if (change.action === "add") unadded.delete(threadId);
      setEditing(null);
      setRemoving(null);
      setDraft("");
    } catch (err) {
      showError(err);
      // Keep the draft and refresh its base revision if another client saved first.
      if (change.action === "add") {
        await window.nimis.getAssistantPreferences(assistantId).then(applyList, showError);
      }
    } finally {
      setBusy(false);
    }
  }

  const changeText = (text: string) => {
    setDraft(text);
    if (editing === "new") unadded.set(threadId, text);
    if (!list || typeof editing !== "number") return;
    const item = { index: editing, text, revision: revision.current };
    edits.edit({}, "item", item, async ({ item }) => {
      if (!item || !item.text.trim()) throw new Error("Enter a preference or delete it from the list.");
      const next = await window.nimis.changeAssistantPreference(item.revision.value, { action: "edit", index: item.index, text: item.text }, assistantId);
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
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { unadded.delete(threadId); setEditing(null); }}>Cancel</Button>
          <Button size="sm" disabled={busy || !draft.trim()} onClick={() => void save({ action: "add", text: draft })}>Add</Button>
        </> : <>
          <AutosaveStatus queue={edits} />
          {!!errors.length && <Button size="sm" variant="outline" onClick={() => {
            edits.takeFailed();
            unadded.set(threadId, draft);
            setEditing("new");
            void window.nimis.getAssistantPreferences(assistantId).then(applyList, showError);
          }}>Keep as new</Button>}
          <Button size="sm" disabled={pending || !!errors.length} onClick={() => setEditing(null)}>Done</Button>
        </>}
      </div>
    </div>
  );

  return (
    <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
      <p className="text-xs leading-relaxed text-muted-foreground">
        How you like this assistant to work. It follows these in every session, from its next message. What you ask for in a message comes first.
      </p>
      {!list ? <p>{error || "Loading…"}</p> : (
        <>
          {list.items.map((item, index) => (
            <div key={index} className="space-y-2 rounded-lg border p-3">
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
            <Button size="sm" variant="outline" onClick={() => { setEditing("new"); setDraft(""); }}><Plus /> Add preference</Button>
            : <p>All {MAX_PREFERENCES} preferences are in use.</p>)}
        </>
      )}
    </div>
  );
}
