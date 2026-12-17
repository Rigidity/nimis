import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { providerLabel } from "@shared/providers";
import { permissionModeLabel } from "@shared/types";
import { Input } from "@/components/ui/input";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";
import { useEffect, useState } from "react";
import { MAX_INSTRUCTIONS, MAX_PREFERENCE_LENGTH, type AssistantCreationPreview, type AssistantSettingsPreview } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { viaHttp } from "./httpBridge";
import { showError } from "./errors";

export function AssistantSettingsReview({ id }: { id: string }) {
  const [local, setLocal] = useState(!viaHttp());
  const [preview, setPreview] = useState<AssistantSettingsPreview>();
  const [draft, setDraft] = useState<string>();
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (viaHttp()) window.nimis.getRemoteAccess().then(state => setLocal(!state.thisDevice)).catch(showError);
  }, []);
  if (!local) return <p>Review assistant settings on the originating Mac.</p>;

  const cancel = () => window.nimis.cancelAssistantSettings(id).catch(showError);
  const review = async () => {
    setPreview(await window.nimis.reviewAssistantSettings(id));
  };
  const save = async (text: string, creationName?: string) => {
    setBusy(true);
    try {
      await window.nimis.approveAssistantSettings(id, text, creationName);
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
          {preview.action === "create"
            ? <CreationEditor name={name ?? preview.name} draft={draft ?? preview.draft} {...{ preview, setName, setDraft, busy, save, cancel }} />
            : <SettingsEditor draft={draft ?? preview.draft} {...{ preview, setDraft, busy, save, cancel }} />}
        </DialogContent>
      </Dialog>}
    </div>
  );
}

export function SettingsEditor({ preview, draft, setDraft, busy, save, cancel }: {
  preview: Exclude<AssistantSettingsPreview, AssistantCreationPreview>;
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

export function CreationEditor({ preview, name, setName, draft, setDraft, busy, save, cancel }: {
  preview: AssistantCreationPreview;
  name: string;
  setName: (name: string) => void;
  draft: string;
  setDraft: (draft: string) => void;
  busy: boolean;
  save: (text: string, name: string) => void;
  cancel: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Create an ordinary assistant</DialogTitle>
        <DialogDescription className="break-all">
          New folder {preview.folder}<br />Home {preview.home}<br />Primary thread {preview.primaryId}
        </DialogDescription>
      </DialogHeader>
      <p className="text-sm">{preview.first
        ? "This will be your first assistant and the default for voice requests without a selected assistant."
        : "Your default assistant stays the same."} Visible on paired devices. Other threads can send messages but cannot read its history.</p>
      <p className="text-sm">{providerLabel(preview.provider)} · {preview.model} · {preview.effort} effort · {permissionModeLabel("plan", preview.provider)}.
        {" "}It can read registered project code and eligible messages and replies in ordinary non-assistant threads.
        It can use linked MCP accounts on request. Separate browser profile. Provider tools keep their own account access.
        Local memory saving is on by default. Automatic recall from connected accounts stays off unless separately enabled. Creation starts no session or schedule. Future messages may incur charges.</p>
      <label className="text-sm font-semibold">Name
        <Input disabled={busy} maxLength={100} value={name} onChange={e => setName(e.target.value)} />
      </label>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        Replace instructions with preset
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft("")}>Blank</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(ASSISTANT_INSTRUCTIONS)}>Coding</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(preview.draft)}>Restore proposal ({preview.preset})</Button>
      </div>
      <label className="text-sm font-semibold">Instructions · Blank keeps shared Nimis guidance
        <Textarea className="mt-1 max-h-60 min-h-28 font-mono font-normal" value={draft} disabled={busy}
          maxLength={MAX_INSTRUCTIONS} onChange={e => setDraft(e.target.value)} />
      </label>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={cancel}>Cancel proposal</Button>
        <Button disabled={busy || !name.trim()} onClick={() => save(draft, name.trim())}>Approve and create</Button>
      </DialogFooter>
    </>
  );
}
