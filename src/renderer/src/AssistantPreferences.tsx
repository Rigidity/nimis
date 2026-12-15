import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { MAX_PREFERENCES, MAX_PREFERENCE_LENGTH, type AssistantPreferences, type PreferenceChange } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { errorText, showError } from "./errors";

export function AssistantPreferencesCard({ onBusy }: { onBusy?: (busy: boolean) => void }) {
  const [list, setList] = useState<AssistantPreferences>();
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [draft, setDraft] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    window.nimis.getAssistantPreferences().then(
      value => { if (active) setList(value); },
      err => { if (active) setError(errorText(err)); },
    );
    return () => { active = false; };
  }, []);

  async function save(change: PreferenceChange) {
    if (!list || busy) return;
    setBusy(true);
    onBusy?.(true);
    try {
      setList(await window.nimis.changeAssistantPreference(list.revision, change));
      setEditing(null);
      setRemoving(null);
      setDraft("");
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }

  const idle = editing === null && removing === null;
  const editor = editing !== null && (
    <div className="space-y-2">
      <Textarea autoFocus aria-label="Preference" maxLength={MAX_PREFERENCE_LENGTH} placeholder="For example, lead with the review findings."
        value={draft} onChange={event => setDraft(event.target.value)} disabled={busy} />
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted-foreground">{draft.length}/{MAX_PREFERENCE_LENGTH}</span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
        <Button size="sm" disabled={busy || !draft.trim()} onClick={() => void save(editing === "new"
          ? { action: "add", text: draft }
          : { action: "edit", index: editing, text: draft })}>Save preference</Button>
      </div>
    </div>
  );

  return (
    <Card className="gap-3 px-4.5 py-4 text-sm">
      <div className="space-y-1">
        <h3 className="font-medium">Personal preferences</h3>
        <p className="text-xs text-muted-foreground">Added by you in Settings · Global across assistant sessions</p>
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
                      <Button size="sm" variant="outline" onClick={() => { setEditing(index); setDraft(item); }}>Edit</Button>
                      <Button size="sm" variant="ghost" onClick={() => setRemoving(index)}>Delete</Button>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
          {editing === "new" && editor}
          {idle && (list.items.length < MAX_PREFERENCES ?
            <Button size="sm" variant="outline" className="self-start" onClick={() => { setEditing("new"); setDraft(""); }}><Plus /> Add preference</Button>
            : <p>All {MAX_PREFERENCES} preferences are in use.</p>)}
        </>
      )}
    </Card>
  );
}
