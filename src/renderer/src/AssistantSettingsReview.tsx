import { FollowUpEditor, type FollowUpDraft } from "./FollowUpEditor";
import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { OptionSelect } from "./OptionSelect";
import { providerLabel, providerOfModel, type ProviderId } from "@shared/providers";
import { BYPASS_ASKS, effortLabel, permissionModeLabel, permissionWithin, type PermissionMode } from "@shared/types";
import { Input } from "@/components/ui/input";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";
import { useEffect, useState } from "react";
import { MAX_INSTRUCTIONS, MAX_PREFERENCE_LENGTH, type AssistantCreationPreview, type AssistantProfilePreview, type AssistantSettingsPreview } from "@shared/assistantPreferences";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { viaHttp } from "./httpBridge";
import { errorText, showError } from "./errors";

export function AssistantSettingsReview({ id }: { id: string }) {
  const [local, setLocal] = useState(!viaHttp());
  const [preview, setPreview] = useState<AssistantSettingsPreview>();
  const [followUp, setFollowUp] = useState<FollowUpDraft>();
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
      if (preview?.action === "profile" && preview.field === "permissionMode") {
        // The provider can apply a stricter mode before rejecting the request.
        setPreview(undefined);
        setDraft(undefined);
        showError(new Error(errorText(err) + " Check the current permissions. Cancel this proposal and request a new one to try again."));
      } else showError(err);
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
          {preview.action === "followUp"
            ? <FollowUpEditor draft={followUp} setDraft={setFollowUp} {...{ preview, busy, save, cancel }} />
            : preview.action === "create"
            ? <CreationEditor name={name ?? preview.name} draft={draft ?? preview.draft} {...{ preview, setName, setDraft, busy, save, cancel }} />
            : preview.action === "profile"
            ? <ProfileEditor draft={draft ?? preview.draft} {...{ preview, setDraft, busy, save, cancel }} />
            : <SettingsEditor draft={draft ?? preview.draft} {...{ preview, setDraft, busy, save, cancel }} />}
        </DialogContent>
      </Dialog>}
    </div>
  );
}

export function SettingsEditor({ preview, draft, setDraft, busy, save, cancel }: {
  preview: Extract<AssistantSettingsPreview, { before: string }>;
  draft: string;
  setDraft: (draft: string) => void;
  busy: boolean;
  save: (text: string) => void;
  cancel: () => void;
}) {
  if (preview.action === "automaticSaving") return <>
    <DialogHeader>
      <DialogTitle className="break-words">Automatic memory saving · {preview.name}</DialogTitle>
      <DialogDescription className="break-all">Home {preview.home}<br />Primary thread {preview.primaryId}</DialogDescription>
    </DialogHeader>
    <p className="text-sm">Current · {preview.before === "on" ? "On" : "Off"}</p>
    <OptionSelect label="Automatic memory saving" value={draft} onChange={setDraft} disabled={busy}
      options={[{ value: "on", label: "On" }, { value: "off", label: "Off" }]} />
    <div className="space-y-2 text-sm" aria-live="polite">
      {draft === preview.before && <p>Already set to {draft === "on" ? "On" : "Off"}. Cancel to keep this setting.</p>}
      <p>{draft === "on"
        ? "Edits to existing notes save as you type in Memory. During future work, this assistant may write and commit notes without a separate request. Before a manual session change, Nimis asks this assistant to update its notes. This can write files and spend usage."
        : "Save edits manually in Memory. Nimis skips the automatic notes update before manual session changes and asks this assistant to write notes only on request."}</p>
      <p>Applies to future saves and messages. Reopen Memory to refresh an open editor. Work already running and filesystem access are unaffected.</p>
      <p>Existing notes, recall, history and visibility stay unchanged. This ordinary assistant does not become Private or Incognito.</p>
    </div>
    <DialogFooter>
      <Button variant="outline" disabled={busy} onClick={cancel}>Cancel proposal</Button>
      <Button disabled={busy || draft === preview.before} onClick={() => save(draft)}>
        {draft === "on" ? "Enable automatic saving" : "Disable automatic saving"}
      </Button>
    </DialogFooter>
  </>;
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

const profileLabels = { browserProfile: "Embedded browser profile", name: "Name", model: "Provider and model", effort: "Reasoning effort", permissionMode: "Permission mode" };

function accessDescription(provider: ProviderId, mode: PermissionMode, bypass: AssistantProfilePreview["bypassAsks"]) {
  if (provider === "codex") {
    switch (mode) {
      case "plan": return "Read-only sandbox with network access. Codex can ask to go beyond it.";
      case "default": return "Workspace writes and network access. Codex asks before commands outside known safe reads.";
      case "acceptEdits": return "Workspace edits and network access. Codex can apply local edits without asking.";
      case "auto": return "Workspace writes and network access without asking. Codex asks before escalation.";
      case "bypassPermissions": return "Full system and network access without approval prompts.";
    }
  }
  switch (mode) {
    case "plan": return "Claude can explore in read-only mode.";
    case "default": return "Claude asks before tools that need approval.";
    case "acceptEdits": return "Claude can apply edits without asking.";
    case "auto": return "Claude uses its classifier to decide which actions need approval.";
    case "bypassPermissions": return "Claude skips normal permission prompts. Remaining safety checks follow Settings · " +
      BYPASS_ASKS.find(option => option.value === bypass)?.label + "." +
      (bypass === "approve" ? " Nimis still denies requests to remove the home folder, filesystem root or another top-level path." : "");
  }
}

export function ProfileEditor({ preview, draft, setDraft, busy, save, cancel }: {
  preview: AssistantProfilePreview;
  draft: string;
  setDraft: (draft: string) => void;
  busy: boolean;
  save: (text: string) => void;
  cancel: () => void;
}) {
  const { name, field, provider, permissionMode, model, effort, activeSettings } = preview;
  const value = draft.trim();
  const nextProvider = field === "model" ? providerOfModel(value) : provider;
  const nextMode = field === "permissionMode" ? value as PermissionMode : permissionMode;
  const switching = provider !== nextProvider;
  const widening = !permissionWithin(nextMode, permissionMode);
  const blocked = switching && preview.busy ? "Switching providers requires an idle assistant with no queued messages or background work."
    : widening && provider === "codex" && preview.activeTurn ? "Codex permissions cannot increase during a turn." : null;
  const label = profileLabels[field];
  const browserLabel = (id?: string) => preview.options.find(o => o.value === id)?.label;
  const before = field === "browserProfile" ? browserLabel(preview.browserProfile) : field === "model" ? providerLabel(provider) + " · " + (model ?? "Default")
    : field === "permissionMode" ? permissionModeLabel(permissionMode, provider) : field === "effort" ? effortLabel(effort) : name;
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">{label} · {name}</DialogTitle>
        <DialogDescription className="break-all">Home {preview.home}<br />Primary thread {preview.primaryId}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2 text-sm">
        <p className="break-words">Selected · {before}</p>
        <label className="block font-semibold" htmlFor="profile-value">Proposed {label.toLowerCase()}</label>
        {field === "name"
          ? <Input id="profile-value" disabled={busy} maxLength={100} value={draft} onChange={e => setDraft(e.target.value)} />
          : <OptionSelect id="profile-value" label={label} options={preview.options} value={draft} disabled={busy} onChange={setDraft} />}
      </div>
      <div className="space-y-2 text-sm" aria-live="polite">
        {field === "browserProfile" ? <>
          <p className="font-medium">After approval · {browserLabel(value)}</p>
          <p>Changing this setting immediately revokes access to the previous profile and closes its page.
            Unsaved work may be lost. Each profile keeps its own saved logins. Refreshing browser tools on a later message can stop development servers in this session.</p>
          {value === "off" ? <p>The embedded browser will be off for this assistant.</p> :
            <p>This assistant can use signed-in accounts in the selected profile, including during future scheduled work.
              Access starts on the next message after the current turn, approvals and background tasks finish.</p>}
          <p>Existing schedules routed through this assistant, including worker roles, will pause when due.
            Recreate them to use the new setting, even if you switch back.</p>
          <p>Workers do not inherit this profile. Other browsers, provider tools and linked accounts stay unchanged.</p>
        </> : field === "name" ? <p>The assistant’s display name changes immediately. Its folder and session stay the same.</p> :
          <>
            <p className="break-all">Proposed selection · {providerLabel(nextProvider)} · {field === "model" ? value : model ?? "Default"} · {field === "effort" ? value : effort} effort · {permissionModeLabel(nextMode, nextProvider)}</p>
            {preview.activeTurn && provider === "codex" &&
              <p className="break-words">{activeSettings ? "Running Codex turn · " + (activeSettings.model ?? "Default") + " · " +
                effortLabel(activeSettings.effort) + " effort · " + permissionModeLabel(activeSettings.permissionMode, provider) + ". "
                : "The running Codex turn may use different settings. "}
                Its existing sandbox permissions stay in effect until the turn finishes or is stopped.</p>}
            {switching ? <>
              <p>A new session with {providerLabel(nextProvider)} can use this home’s instructions, preferences, notes and tools.
                History stays in Nimis. Watches and the checklist carry over.</p>
              <p>{!preview.hasSession ? "Your next message starts the session." : preview.automaticSaving
                ? "The current provider gets a turn to update notes first. If that succeeds, the new provider starts a fresh session. Both may incur charges."
                : "The new session starts immediately without a note update and may incur charges."}</p>
              {preview.hasSession && <p>After a successful switch, the new provider receives messages queued during the switch and can automatically resume unfinished work. If the switch is called off, queued messages may go to the current provider.</p>}
            </> : field === "permissionMode" ? <p>{provider === "codex"
              ? "Codex uses the new sandbox on its next turn. Standard MCP approval rules and delegation limits change when saved."
              : "Applies to the current Claude session and future turns once confirmed."}</p>
              : <p>Used on the next turn. The current turn may also change if the provider supports it. Model and effort can affect cost.</p>}
            {(switching || field === "permissionMode") && <>
              <p className="font-medium">{widening && "Increases permissions. "}{accessDescription(nextProvider, nextMode, preview.bypassAsks)}</p>
              {nextProvider === "codex" && (nextMode === "auto" || nextMode === "bypassPermissions") &&
                <p>Codex skips routine MCP tool prompts, including for actions outside the workspace. Required user decisions still apply.</p>}
              <p>Provider tools keep their own access. Linked MCP tools remain available on request in every mode, including Plan, without a separate Nimis prompt.</p>
            </>}
          </>}
        {field !== "browserProfile" && <p>Linked accounts, browser profile and privacy stay unchanged.</p>}
        {(field === "model" || field === "effort") &&
          <p>Scheduled worker roles owned by this assistant inherit its model and effort, which can change unattended costs. A change during worker setup can pause the schedule.</p>}
        {(switching || field === "permissionMode") &&
          <p>Schedules tied to the previous provider or permissions can pause at their next check. You may need to recreate them.</p>}
        {blocked && <p className="font-medium text-destructive">{blocked} Cancel this proposal. Once the assistant is idle, request a new proposal from another thread or use the assistant’s settings.</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={cancel}>Cancel proposal</Button>
        <Button disabled={busy || !!blocked || !value || value === preview[field]} onClick={() => save(value)}>
          {field === "browserProfile" ? (value === "off" ? "Turn off browser" : "Approve browser access") :
            switching ? "Approve provider switch" : widening ? "Approve increased permissions" : "Approve and save"}
        </Button>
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
