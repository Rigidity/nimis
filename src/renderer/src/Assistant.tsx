import { BellRing, Copy, Glasses, KeyRound, Mic, Plus, RotateCcw, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { providerLabel, providerOfModel } from "@shared/providers";
import { permissionModeLabel, type PermissionMode, type PresetUpdate, type RemoteAccessState, type Settings, type Thread } from "@shared/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card } from "@/components/ui/card";
import { MAX_INSTRUCTIONS } from "@shared/assistantPreferences";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { CodingPresetUpdate, comparedVersion, isEdit, keptMine, takePreset, type InstructionsEdit } from "./CodingPresetUpdate";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { showError } from "./errors";
import { useLoadOnce } from "./firstLoad";
import { LoadFailure } from "./LoadFailure";
import { keepRequest, keptRequest } from "./requestedSession";
import { timeAgoPhrase } from "./time";
import { AssistantBrowserProfileRow } from "./AssistantBrowserProfileRow";
import { AssistantMemory } from "./AssistantMemory";
import { ModelSelect, PermissionSelect, SettingRow } from "./FormParts";

/**
 * Settings → Assistant: sets up the user's long-lived assistant (see Thread.assistant), or, once it's
 * there, says where it lives and opens it.
 */

export function AssistantCard({ settings, assistant, home, homeId, homeName, additional, onOpenThread, onAdd, children }: {
  homeId?: string;
  homeName?: string;
  additional: boolean;
  settings: Settings;
  assistant: Thread | undefined;
  home: string | undefined;
  onOpenThread: (threadId: string) => void;
  /** Sets up another assistant, when that's offered here. */
  onAdd?: () => void;
  /** More rows, for what's kept outside it. */
  children?: ReactNode;
}) {
  const [nameOverride, setName] = useState<string>();
  const name = nameOverride ?? homeName ?? (additional ? "" : "Assistant");
  const [creating, setCreating] = useState(false);
  const [saved, setSaved] = useState<string | undefined>(homeId ? undefined : additional ? "" : ASSISTANT_INSTRUCTIONS);
  const [presetUpdate, setPresetUpdate] = useState<PresetUpdate | null>(null);
  const [edit, setEdit] = useState<InstructionsEdit>({});
  const { draft } = edit;
  const presetVersion = comparedVersion(!!presetUpdate, edit);
  const asDraft = (value: string) => isEdit(value, saved, presetUpdate) ? value : undefined;
  const editInstructions = (value: string) => setEdit({ ...edit, draft: asDraft(value) });
  const instructions = draft ?? saved;
  const [modelOverride, setSessionModel] = useState<string>();
  /** Whether a new session was asked for what's changed here, so it's kept until that saves it (see requestedSession.ts). */
  const [requested, setRequested] = useState(false);
  const loaded = useRef(false);
  useEffect(() => {
    if (!settings.assistantProfiles || !homeId) return;
    let request = 0;
    function refresh(id: string) {
      const current = ++request;
      void Promise.all([window.nimis.getAssistantInstructions(id), window.nimis.getAssistantPresetUpdate(id)]).then(([value, update]) => {
        if (current !== request) return;
        setPresetUpdate(update);
        const committed = value ?? ASSISTANT_INSTRUCTIONS;
        setSaved(committed);
        if (!loaded.current) {
          loaded.current = true;
          const kept = assistant && keptRequest(assistant.id, { instructions: committed, model: assistant.model });
          if (kept) {
            setRequested(true);
            setEdit(edit => edit.draft === undefined ? kept.edit : edit);
            setSessionModel(model => model ?? kept.model);
            return;
          }
        }
        setEdit(edit => edit.draft === undefined || isEdit(edit.draft, committed, update) ? edit : {});
      }, showError);
    }
    refresh(homeId);
    const off = window.nimis.onEvent(e => {
      if (e.type === "resync" || (e.type === "assistant-settings-changed" && e.threadId === assistant?.id)
          || (e.type === "thread-event" && e.event.threadId === assistant?.id && e.event.event.kind === "new-session")) refresh(homeId);
    });
    return () => { request++; off(); };
  }, [homeId, assistant?.id, settings.assistantProfiles]);
  const keepMine = async (id: string) => {
    try {
      await window.nimis.keepAssistantInstructions(id, CODING_PRESET_VERSION);
      setPresetUpdate(null);
      setEdit(keptMine);
    } catch (error) {
      showError(error);
    }
  };
  const editor = settings.assistantProfiles && (
    <SettingRow stacked title="Instructions" description={assistant ? "Start a new session below to apply changes. Blank keeps only shared Nimis guidance." : "Start blank or customize the coding preset. Nimis tool guidance is always included."}
      details={<p>The Coding preset improves with Nimis updates. Lines you add after it are kept, and each new session gets the latest preset. If you edit the preset itself, your copy stays as it is and updates are shown here to compare.</p>}>
      <div className="mb-2 flex gap-2">
        <Button size="sm" variant="outline" disabled={creating || instructions === undefined} onClick={() => setEdit({ draft: asDraft("") })}>Blank</Button>
        <Button size="sm" variant="outline" disabled={creating || instructions === undefined} onClick={() => setEdit(takePreset(edit, asDraft(ASSISTANT_INSTRUCTIONS)))}>Coding</Button>
      </div>
      {draft !== undefined && draft !== saved && <p className="mb-2 text-xs text-muted-foreground" role="status">{requested ? "These changes are saved with the next session you start here." : assistant ? "Not saved yet. Start a new session below to save them. Leaving this page or switching assistants discards them." : "Leaving this page or switching assistants discards unsaved instructions."}</p>}
      {presetUpdate && homeId && saved !== undefined && draft !== "" &&
        <CodingPresetUpdate {...{ saved, edit, setEdit }} saving={presetUpdate === "saving"} disabled={creating} onKeep={() => void keepMine(homeId)} />}
      <Textarea aria-label="Assistant instructions" className="max-h-56 min-h-24" maxLength={MAX_INSTRUCTIONS} value={instructions ?? ""} disabled={creating || instructions === undefined} onChange={event => editInstructions(event.target.value)} />
      {assistant && home && <p className="mt-2 text-xs text-muted-foreground wrap-anywhere">
        Its home folder is <code className="select-all">{home}</code>. Its briefing there (CLAUDE.md and AGENTS.md) also shapes how it works, and its notes are kept there.
      </p>}
    </SettingRow>
  );
  const [model, setModel] = useState(settings.defaultModel);
  const [mode, setMode] = useState<PermissionMode>(settings.defaultPermissionMode);
  const [folder, setFolder] = useState("");
  const [confirm, setConfirm] = useState<"reset" | "delete" | null>(null);
  const sessionModel = modelOverride ?? assistant?.model ?? settings.defaultModel;
  useEffect(() => {
    if (modelOverride === assistant?.model) setSessionModel(undefined);
  }, [assistant?.model, modelOverride]);
  const keep = () => {
    if (assistant && saved !== undefined) setRequested(keepRequest(assistant.id, { edit, model: modelOverride, before: { instructions: saved, model: assistant.model } }));
  };
  useEffect(() => {
    if (requested) keep();
  }, [edit, modelOverride, saved, assistant?.model]);

  useEffect(() => {
    if (!assistant && !home && !additional) void window.nimis.assistantFolder().then((f) => setFolder((typed) => typed || f));
  }, [assistant, home, additional]);

  if (assistant) {
    const manage = async (action: "enable" | "disable" | "reset" | "delete") => {
      setCreating(true);
      try {
        await window.nimis.manageAssistant(assistant.id, action);
        if (action === "reset" || action === "delete") toast.success(action === "reset" ? "Assistant reset." : "Assistant deleted.");
      } catch (error) {
        showError(error);
      } finally {
        setCreating(false);
      }
    };
    const ownHome = homeId === assistant.assistantId ? homeId : undefined;
    const erasure = "Erases the Nimis conversation, queue, watches, checklist, personal preferences and memory except holds. Other threads and projects keep running.";
    const startNew = async () => {
      setCreating(true);
      // Before asking, in case the answer never comes.
      keep();
      try {
        await (draft === undefined ? window.nimis.startNewSession(assistant.id, sessionModel)
          : window.nimis.startNewSession(assistant.id, sessionModel, draft, presetVersion));
        toast.success("New session requested. Changes apply when the new session starts.");
        if (homeId && presetUpdate) setPresetUpdate(await window.nimis.getAssistantPresetUpdate(homeId));
      } catch (err) {
        showError(err);
      } finally {
        setCreating(false);
      }
    };
    return (
      <Card className="gap-0 py-0">
        <SettingRow compact id="enable-assistant" title="Enable assistant" description="Turn off when idle to pause messages and automatic activity. All data stays here. Other threads keep running.">
          <div className="flex justify-end">
            <Checkbox id="enable-assistant" checked={!assistant.assistantDisabled} disabled={creating}
              onCheckedChange={enabled => void manage(enabled ? "enable" : "disable")} />
          </div>
        </SettingRow>
        {editor}
        <SettingRow title="Memory" description="Your preferences for how this assistant works, and its notes and files." compact>
          <AssistantMemory inSettings assistantId={assistant.projectId} threadId={assistant.id} openThread={onOpenThread} />
        </SettingRow>
        <SettingRow
          title="New session"
          description={`Now on ${providerLabel(assistant.provider)}. Keeps history, notes, checklist, watches and holds. Pick another agent’s model to switch. The new session uses ${permissionModeLabel(assistant.permissionMode)}.`}
          details={
            <>
              <p>With automatic saving enabled in Memory, the current session is asked to update its notes first. The new one reads them and gets a list of the threads it's watching.</p>
              <p>A long conversation costs more each turn and gets compacted; a new session starts clean.</p>
            </>
          }
        >
          <div className="flex items-center gap-2">
            <ModelSelect value={sessionModel} onChange={setSessionModel} providers={settings.providers} />
            <Button size="sm" variant="outline" onClick={() => void startNew()} disabled={creating || assistant.assistantDisabled}>
              <RotateCcw /> Start
            </Button>
          </div>
        </SettingRow>
        {ownHome && <AssistantBrowserProfileRow key={JSON.stringify([assistant.assistantId, assistant.id])}
          assistantId={ownHome} primaryId={assistant.id} />}
        {children}
        <SettingRow stacked title="Reset or delete" description={erasure}>
          <p className="text-xs text-muted-foreground">Both copy CLAUDE.md and AGENTS.md to a fresh folder, skipping linked files. Old notes stay on disk. Provider records are unchanged.</p>
          <div className="my-2.5 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={creating} onClick={() => setConfirm("reset")}>Reset assistant</Button>
            <Button size="sm" variant="destructive" disabled={creating} onClick={() => setConfirm("delete")}>Delete assistant</Button>
          </div>
          <p className="text-xs text-muted-foreground">Reset keeps the assistant and its model settings. Delete removes it until you set it up again.</p>
        </SettingRow>
        <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirm === "reset" ? "Reset assistant?" : "Delete assistant?"}</AlertDialogTitle>
              <AlertDialogDescription>
                {confirm === "reset" ? "Start fresh with the same settings." : "Remove the assistant until you set it up again."} {erasure} This home keeps its browser profiles, saved logins and browser selection. The old folder stays on disk. The new home keeps instruction files unless they are links. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => confirm && void manage(confirm)}>
                {confirm === "reset" ? "Reset assistant" : "Delete assistant"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <div className="flex flex-wrap justify-end gap-2 border-t px-4.5 py-3">
          {onAdd && <Button size="sm" variant="outline" onClick={onAdd}><Plus /> Add another assistant</Button>}
          <Button size="sm" onClick={() => onOpenThread(assistant.id)}>
            <Sparkles /> Open the assistant
          </Button>
        </div>
      </Card>
    );
  }

  const create = async () => {
    setCreating(true);
    try {
      const thread = await window.nimis.createAssistant({ profile: settings.assistantProfiles ? { name, instructions: instructions ?? "", assistantId: homeId, presetVersion } : undefined, model, permissionMode: mode, folder: home ? undefined : folder.trim() || undefined });
      onOpenThread(thread.id);
    } catch (err) {
      showError(err);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Card className="gap-0 py-0">
      {settings.assistantProfiles && <SettingRow title="Name" id="assistant-name" description="Shown in the sidebar. Rename it there at any time.">
        <Input id="assistant-name" value={name} maxLength={100} onChange={event => setName(event.target.value)} />
      </SettingRow>}
      {editor}
      <SettingRow title="Model" description="Also picks the agent it runs with.">
        <ModelSelect value={model} onChange={setModel} providers={settings.providers} />
      </SettingRow>
      <SettingRow title="Permissions" description="How its own tool calls are handled. The threads it starts can't have more.">
        <PermissionSelect provider={providerOfModel(model)} value={mode} onChange={setMode} />
      </SettingRow>
      {home ? (
        <SettingRow title="Home folder" description="Setup uses the briefing and any notes in this folder.">
          <span className="block truncate font-mono text-xs" title={home}>
            {home}
          </span>
        </SettingRow>
      ) : (
        <SettingRow id="assistant-folder" title="Home folder" description={additional ? "Leave empty to create a separate folder automatically." : "An empty folder, or a git repository. Made, as a git repository, if it isn't one; its briefing and notes go here."}>
          <Input id="assistant-folder" className="font-mono text-xs" value={folder} onChange={(e) => setFolder(e.target.value)} />
        </SettingRow>
      )}
      {children}
      <div className="flex justify-end border-t px-4.5 py-3">
        <Button size="sm" onClick={() => void create()} disabled={creating || !name.trim() || (settings.assistantProfiles && instructions === undefined)}>
          <Sparkles /> Set up the assistant
        </Button>
      </div>
    </Card>
  );
}

/**
 * Settings → Notifications: the ntfy topic the assistant's notifications go to (see notify_user),
 * with a test that sends one to the phone before the settings are saved.
 */
export function PhoneNotificationsCard({ topic, token, hours, invalidHours, onTopic, onToken, onHours }: {
  topic: string;
  token: string;
  hours: Settings["phoneQuietHours"];
  invalidHours: boolean;
  onTopic: (v: string) => void;
  onToken: (v: string) => void;
  onHours: (v: Settings["phoneQuietHours"]) => void;
}) {
  const [sending, setSending] = useState(false);
  // Clearing one that has no address mustn't take the field away before it's left, which is when it's saved.
  const [hadToken] = useState(!!token);
  const test = async () => {
    setSending(true);
    try {
      const saved = await window.nimis.getSettings();
      if (saved.ntfyTopic !== topic || saved.ntfyToken !== token) throw new Error("Check the saved address and token before testing.");
      await window.nimis.testNotification(saved.ntfyTopic, saved.ntfyToken);
      toast.success("Sent. It should be on your phone now.");
    } catch (err) {
      showError(err);
    } finally {
      setSending(false);
    }
  };
  return (
    <Card className="gap-0 py-0">
      <SettingRow
        id="ntfy-topic"
        title="Phone notification address (ntfy)"
        description="Alerts go to this ntfy topic. Subscribe to the same one in the ntfy app on your phone."
        details={
          <>
            <p>Any active thread with permission to send notifications can use this topic, even without an assistant. Messages can include details about your work.</p>
            <p>Anyone who knows a topic's name can read it on ntfy.sh, so make it hard to guess, or use your own ntfy server and an access token.</p>
            <p>To reach the iPhone app while the phone is locked, your own server needs <code>upstream-base-url: "https://ntfy.sh"</code> in its config; ntfy.sh passes the wake-up on to Apple.</p>
          </>
        }
      >
        <Input id="ntfy-topic" className="font-mono text-xs" placeholder="https://ntfy.sh/your-topic" value={topic} onChange={(e) => onTopic(e.target.value)} />
      </SettingRow>
      {(topic.trim() || token || hadToken) && (
        <SettingRow id="ntfy-token" title="Access token" description="Only for an address that needs one. Switching servers clears the token.">
          <Input id="ntfy-token" type="password" className="font-mono text-xs" value={token} onChange={(e) => onToken(e.target.value)} />
        </SettingRow>
      )}
      <SettingRow
        compact
        id="quiet-hours"
        title="Phone quiet hours"
        description="Save routine updates for one recap. Decisions still come through. Approved wake alarms always do."
        details="Uses your computer’s local time. Changing or clearing the address discards pending updates."
      >
        <Checkbox id="quiet-hours" checked={hours.enabled} onCheckedChange={v => onHours({ ...hours, enabled: v === true })} />
      </SettingRow>
      {hours.enabled && (
        <div className="grid grid-cols-2 gap-3 border-t px-4.5 py-3">
          {(["start", "end"] as const).map(key => (
            <label key={key} className="min-w-0 space-y-1 text-sm">
              {key === "start" ? "Start" : "End"} (computer time)
              <Input type="time" aria-invalid={invalidHours} value={hours[key]} onChange={e => onHours({ ...hours, [key]: e.target.value })} />
            </label>
          ))}
          {invalidHours && <p role="alert" className="col-span-2 text-sm text-destructive">Choose two different times for phone quiet hours.</p>}
        </div>
      )}
      <div className="flex justify-end border-t px-4.5 py-3">
        <Button size="sm" variant="outline" onClick={() => void test()} disabled={sending || !topic.trim()}>
          <BellRing /> Send a test
        </Button>
      </div>
    </Card>
  );
}

const copy = (text: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast.success("Copied."),
    (err: unknown) => showError(err),
  );

/** The address a phone reaches Nimis at, then `path`, and whether it's known or a placeholder. */
function phoneAddress(state: RemoteAccessState, path: string): { address: string; known: boolean } {
  // A phone can't reach the Mac's loopback address: then it's tailscale serve's, which nimis doesn't know.
  const known = state.bind === "tailnet" && !!state.url;
  return { address: `${known ? state.url : "https://<your computer's tailscale serve address>"}${path}`, known };
}

/**
 * A remote access token that can only ask the assistant (the voice shortcut's or the glasses'): make,
 * replace or turn it off. The token just made is shown this once, until it's turned off or replaced
 * (from another window, say), with `setup` saying where it goes. Until remote access's state has loaded, nothing shows but why it couldn't.
 */
function RemoteTokenCard({ kind, title, intro, details, warning, tokenLabel, setup, children }: {
  kind: "voice" | "glasses" | "hub";
  title: string;
  intro: string;
  details: ReactNode;
  warning: string;
  tokenLabel: string;
  setup: (state: RemoteAccessState) => ReactNode;
  /** Shared settings below the card can depend on more than one token. */
  children?: (state: RemoteAccessState) => ReactNode;
}) {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  const [made, setMade] = useState<{ token: string; createdAt: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const missing = useLoadOnce(() => window.nimis.getRemoteAccess().then(setState));
  useEffect(() => window.nimis.onEvent((e) => {
    if (e.type === "remote-access-updated") setState(e.state);
  }), []);
  if (!state) return missing && <Card className="px-4.5 py-4 text-sm"><LoadFailure text={`Couldn't load ${kind === "voice" ? "the voice shortcut" : "the glasses connection"}. ${missing.reason}`} retry={missing.retry} /></Card>;

  const calls = kind === "voice"
    ? { create: () => window.nimis.createVoiceToken(), revoke: () => window.nimis.revokeVoiceToken() }
    : kind === "hub"
    ? { create: () => window.nimis.createHubToken(), revoke: () => window.nimis.revokeHubToken() }
    : { create: () => window.nimis.createGlassesToken(), revoke: () => window.nimis.revokeGlassesToken() };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };
  const make = () =>
    run(async () => {
      const { token, state: next } = await calls.create();
      const stored = next[kind];
      setMade(stored && { token, createdAt: stored.createdAt });
      setState(next);
    });
  const turnOff = () =>
    run(async () => {
      setState(await calls.revoke());
      setMade(null);
    });
  const stored = state[kind];
  const token = made && stored?.createdAt === made.createdAt ? made.token : null;

  const card = (
    <Card className="gap-0 py-0">
      <SettingRow
        title={title}
        setting={kind === "voice" ? "Voice shortcut" : kind === "hub" ? "Even Hub" : "Even G2 glasses"}
        description={stored ? `Made ${timeAgoPhrase(stored.createdAt)}, ${stored.lastUsedAt ? `last used ${timeAgoPhrase(stored.lastUsedAt)}` : "not used yet"}.` : intro}
        details={details}
      >
        <div className="flex items-center justify-end gap-2">
          {stored && (
            <Button size="sm" variant="ghost" onClick={() => void turnOff()} disabled={busy}>
              Turn off
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void make()} disabled={busy}>
            <KeyRound /> {stored ? "New token" : "Make a token"}
          </Button>
        </div>
      </SettingRow>
      {!state.enabled && stored && <p className="border-t px-4.5 py-3 text-xs text-warning">{warning}</p>}
      {token && (
        <div className="flex flex-col gap-3 border-t px-4.5 py-3.5 text-sm">
          <p className="text-muted-foreground">Copy the token now: Nimis won't show it again. A new token replaces this one.</p>
          <div className="flex items-center gap-2">
            <Input readOnly className="font-mono text-xs" value={token} onFocus={(e) => e.target.select()} aria-label={tokenLabel} />
            <Button size="sm" variant="outline" onClick={() => void copy(token)}>
              <Copy /> Copy
            </Button>
          </div>
          <div>
            {setup(state)}
            {kind !== "hub" && <p className="mt-1.5 text-xs text-muted-foreground">Use the address your phone reaches Nimis at: your computer's tailscale serve address, or the Tailnet address remote access shows.</p>}
          </div>
        </div>
      )}
    </Card>
  );
  return <>{card}{children?.(state)}</>;
}

/**
 * Settings → Devices: the voice shortcut's token (see NimisApi.createVoiceToken). A Siri Shortcut
 * sends what the user says to the assistant over remote access and reads its reply aloud.
 */
export function VoiceShortcutCard({ recipient }: { recipient?: string }) {
  return (
    <RemoteTokenCard
      kind="voice"
      title={recipient ? `Voice shortcut · ${recipient}` : "Voice shortcut · Default assistant unavailable"}
      intro="Talk to the assistant through Siri, even with your phone locked: a Shortcut sends what you say and reads the reply aloud."
      details={
        <>
          <p>It reaches Nimis through remote access, so turn that on above and reach it from your phone through Tailscale.</p>
          <p>The Shortcut waits up to 50 seconds for the reply. When the assistant takes longer, Siri says so, and the reply comes as a phone notification once it's done (when phone notifications are set up).</p>
          <p>The token only sends messages to the assistant; it can't do anything else in Nimis.</p>
        </>
      }
      warning="Remote access is off, so the shortcut can't reach Nimis. Turn on Remote access above."
      tokenLabel="Voice token"
      setup={(state) => (
        <>
          <p className="mb-1.5 flex items-center gap-1.5 font-medium">
            <Mic className="size-4" /> In the Shortcuts app, make a shortcut named what you'll say to Siri (“Ask Nimis”), with:
          </p>
          <ol className="ml-5 list-decimal space-y-1 text-muted-foreground">
            <li>
              <span className="text-foreground">Dictate Text</span>.
            </li>
            <li>
              <span className="text-foreground">Get Contents of URL</span>: <code className="font-mono text-xs break-all">{phoneAddress(state, "/voice").address}</code>, method POST, a header <code className="font-mono text-xs">Authorization</code> of <code className="font-mono text-xs">Bearer</code> and the token, and a JSON request body with a <code className="font-mono text-xs">text</code> field set to the Dictated Text.
            </li>
            <li>
              <span className="text-foreground">Speak Text</span>, with the Contents of URL.
            </li>
          </ol>
        </>
      )}
    />
  );
}

/**
 * Settings → Devices: Even G2 glasses' token (see NimisApi.createGlassesToken). Even AI's Custom agent
 * sends what's asked after "Hey Even" to the assistant over remote access and shows the reply.
 */
export function GlassesCard({ recipient }: { recipient?: string }) {
  return (
    <RemoteTokenCard
      kind="glasses"
      title={recipient ? `Even G2 glasses · ${recipient}` : "Even G2 glasses · Default assistant unavailable"}
      intro="Ask the assistant with “Hey Even”, even with your phone locked: Even AI's Custom agent sends the question to Nimis and shows the reply on the glasses."
      details={
        <>
          <p>It reaches Nimis through remote access, so turn that on above and reach it from your phone through Tailscale.</p>
          <p>Nimis asks the assistant for a short, plain reply and cuts anything longer so the glasses can show it. When the assistant takes more than 50 seconds, the glasses say so, and the reply comes as a phone notification once it's done (when phone notifications are set up).</p>
          <p>The token only sends questions to the assistant; it can't do anything else in Nimis.</p>
        </>
      }
      warning="Remote access is off, so the glasses can't reach Nimis. Turn on Remote access above."
      tokenLabel="Glasses token"
      setup={(state) => {
        const { address, known } = phoneAddress(state, "/even");
        return (
          <>
            <p className="mb-1.5 flex items-center gap-1.5 font-medium">
              <Glasses className="size-4" /> In the Even app, open Even AI's settings, choose Custom agent under Agent configuration, and enter:
            </p>
            <ol className="ml-5 list-decimal space-y-1 text-muted-foreground">
              <li>
                <span className="text-foreground">URL</span>: <code className="font-mono text-xs break-all">{address}</code>
                {/* A placeholder would only be pasted by mistake. */}
                {known && (
                  <Button size="xs" variant="ghost" className="ml-1 align-middle" onClick={() => void copy(address)} aria-label="Copy the glasses URL">
                    <Copy /> Copy
                  </Button>
                )}
              </li>
              <li>
                <span className="text-foreground">Token</span>: the token above.
              </li>
              <li>Save, then tap the agent's name to select it.</li>
            </ol>
          </>
        );
      }}
    />
  );
}

export function HubCard({ recipient, children }: { recipient?: string; children: (state: RemoteAccessState) => ReactNode }) {
  return (
    <RemoteTokenCard
      kind="hub"
      title={recipient ? `Even Hub · ${recipient}` : "Even Hub · Default assistant unavailable"}
      intro={recipient ? "Private G2 plugin for “Hey Nimis”. Anyone with this token can speak to your default assistant with its usual permissions." : "You can make a token now. Set up or enable the default assistant before connecting the private G2 plugin."}
      details={
        <>
          <p>Scan a QR code for this computer’s HTTPS address ending in /even-hub.html in Even Hub, or install the private plugin. Turn on Remote access above and Dictation in Settings → Voice. This token is separate from Hey Even.</p>
          <p>For the QR command and private installation, see “Private Even Hub plugin” in the Nimis repository’s docs/voice.md.</p>
          <p>Waiting checks your taught phrase on the phone and uses battery. A false wake can send nearby speech to this computer. Listening sends speech for local transcription and the text goes to your assistant. Tap to turn the mic off.</p>
        </>
      }
      warning="Turn on Remote access above so the plugin can reach Nimis."
      tokenLabel="Even Hub token"
      setup={() => <p>Paste into the Nimis plugin in Even Hub on your phone. Check that it shows this computer’s HTTPS address first. Keep the token private.</p>}
    >
      {children}
    </RemoteTokenCard>
  );
}
