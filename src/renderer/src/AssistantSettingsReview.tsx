import { AssistantSettingsDiff } from "./AssistantSettingsDiff";
import { useEffect, useState } from "react";
import { MAX_INSTRUCTIONS, MAX_PREFERENCE_LENGTH, type AssistantSettingsPreview } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { viaHttp } from "./httpBridge";
import { showError } from "./errors";

export function AssistantSettingsReview({ id }: { id: string }) {
  const [local, setLocal] = useState(!viaHttp());
  const [preview, setPreview] = useState<AssistantSettingsPreview>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (viaHttp()) window.nimis.getRemoteAccess().then(state => setLocal(!state.thisDevice)).catch(showError);
  }, []);
  if (!local) return <p>Review assistant settings on the originating Mac.</p>;

  const cancel = () => window.nimis.cancelAssistantSettings(id).catch(showError);
  const review = async () => {
    const value = await window.nimis.reviewAssistantSettings(id);
    setDraft(value.draft);
    setPreview(value);
  };
  const save = async (text: string) => {
    setBusy(true);
    try {
      await window.nimis.approveAssistantSettings(id, text);
    } catch (err) {
      showError(err);
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 p-3 text-sm">
      <span className="flex-1">Proposed assistant settings change</span>
      <Button size="sm" variant="outline" onClick={cancel}>Cancel</Button>
      <Button size="sm" onClick={() => review().catch(showError)}>Review and edit</Button>
      {preview && <Dialog open onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <SettingsEditor {...{ preview, draft, setDraft, busy, save, cancel }} />
        </DialogContent>
      </Dialog>}
    </div>
  );
}

export function SettingsEditor({ preview, draft, setDraft, busy, save, cancel }: {
  preview: AssistantSettingsPreview;
  draft: string;
  setDraft: (draft: string) => void;
  busy: boolean;
  save: (text: string) => void;
  cancel: () => void;
}) {
  const instructions = preview.action === "instructions";
  const deleting = preview.action === "delete";
  const text = instructions ? draft : draft.trim();
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">{instructions ? "Replace instructions" : deleting ? "Delete preference" :
          preview.action === "edit" ? "Edit preference" : "Add preference"} · {preview.name}</DialogTitle>
        <DialogDescription className="break-all">
          Home {preview.home}<br />Primary thread {preview.primaryId}
          {preview.index !== undefined && <><br />Preference #{preview.index + 1}</>}
        </DialogDescription>
      </DialogHeader>
      <p className="text-sm">{instructions
        ? "The running session keeps its instructions. Changes apply when Nimis starts a new session or reloads the existing one. Blank keeps only shared Nimis guidance."
        : "Advisory guidance for the assistant’s next message. Existing conversations retain earlier copies."}
        {" "}Accounts, permissions, privacy and schedules stay unchanged.</p>
      <AssistantSettingsDiff before={preview.before} after={text} />
      {deleting ? <p className="text-sm">After · Preference removed</p> :
        <label className="text-sm font-semibold">After · Edit before saving
          <Textarea className="mt-1 max-h-60 min-h-28 font-mono font-normal" value={draft} disabled={busy}
            maxLength={instructions ? MAX_INSTRUCTIONS : MAX_PREFERENCE_LENGTH} onChange={e => setDraft(e.target.value)} />
        </label>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={cancel}>Cancel proposal</Button>
        <Button variant={deleting ? "destructive" : "default"} disabled={busy || (!deleting && (text === preview.before || (!instructions && !text)))}
          onClick={() => save(text)}>{deleting ? "Approve deletion" : "Approve and save"}</Button>
      </DialogFooter>
    </>
  );
}
