import { BellRing, Copy, Glasses, KeyRound, Mic, RotateCcw, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { providerLabel, providerOfModel } from "@shared/providers";
import { permissionModeLabel, type PermissionMode, type RemoteAccessState, type Settings, type Thread } from "@shared/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card } from "@/components/ui/card";
import { MAX_INSTRUCTIONS } from "@shared/assistantPreferences";
import { adoptCodingPreset, ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { showError } from "./errors";
import { timeAgoPhrase } from "./time";
import { isOrdinary } from "@shared/privacy";
import { AssistantBrowserProfileRow } from "./AssistantBrowserProfileRow";
import { AssistantAccounts } from "./AssistantAccounts";
import { ModelSelect, PermissionSelect, SettingRow } from "./FormParts";

/**
 * Settings → Assistant: sets up the user's long-lived assistant (see Thread.assistant), or, once it's
 * there, says where it lives and opens it.
 */

export function AssistantCard({ settings, assistant, home, homeId, homeName, additional, onOpenThread }: { homeId?: string; homeName?: string; additional: boolean; settings: Settings; assistant: Thread | undefined; home: string | undefined; onOpenThread: (threadId: string) => void }) {
  const [nameOverride, setName] = useState<string>();
  const name = nameOverride ?? homeName ?? (additional ? "" : "Assistant");
  const [creating, setCreating] = useState(false);
  const [saved, setSaved] = useState<string | undefined>(homeId ? undefined : additional ? "" : ASSISTANT_INSTRUCTIONS);
  const [presetUpdated, setPresetUpdated] = useState(false);
  const [draft, setDraft] = useState<string>();
  const editInstructions = (value: string) => setDraft(value === saved ? undefined : value);
  const instructions = draft ?? saved;
  useEffect(() => {
    if (!settings.assistantProfiles || !homeId) return;
    let request = 0;
    function refresh(id: string) {
      const current = ++request;
      void Promise.all([window.nimis.getAssistantInstructions(id), window.nimis.getAssistantPresetUpdated(id)]).then(([value, updated]) => {
        if (current !== request) return;
        setPresetUpdated(updated);
        const committed = value ?? ASSISTANT_INSTRUCTIONS;
        setSaved(committed);
        setDraft(draft => draft === committed ? undefined : draft);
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
      setPresetUpdated(false);
      // Back to the saved copy from the new preset, but never over anything they typed.
      setDraft(draft => saved !== undefined && draft === adoptCodingPreset(saved) ? undefined : draft);
    } catch (error) {
      showError(error);
    }
  };
  const editor = settings.assistantProfiles && (
    <SettingRow stacked title="Instructions" description={assistant ? "Start a new session below to apply changes. Blank keeps only shared Nimis guidance." : "Start blank or customize the coding preset. Nimis tool guidance is always included."}
      details={<p>The Coding preset improves with Nimis updates. Lines you add after it are kept, and each new session gets the latest preset. If you edit the preset itself, your copy stays as it is and updates are shown here to compare.</p>}>
      <div className="mb-2 flex gap-2">
        <Button size="sm" variant="outline" disabled={creating || instructions === undefined} onClick={() => editInstructions("")}>Blank</Button>
        <Button size="sm" variant="outline" disabled={creating || instructions === undefined} onClick={() => editInstructions(ASSISTANT_INSTRUCTIONS)}>Coding</Button>
      </div>
      {draft !== undefined && draft !== saved && <p className="mb-2 text-xs text-muted-foreground" role="status">Switching assistants discards unsaved instructions.</p>}
      {presetUpdated && homeId && saved !== undefined && (
        <section aria-label="Coding preset update" className="mb-2 space-y-2 rounded-md border p-3 text-xs">
          <p className="font-medium">The Coding preset was updated</p>
          <p className="text-muted-foreground">Your edited copy may not have the latest changes. This compares your copy with {draft === undefined ? "the new preset" : "the draft below"}.</p>
          <AssistantSettingsDiff before={saved} after={draft ?? adoptCodingPreset(saved)} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={creating} onClick={() => editInstructions(adoptCodingPreset(draft ?? saved))}>Use new preset</Button>
            <Button size="sm" variant="outline" disabled={creating} onClick={() => void keepMine(homeId)}>Keep mine</Button>
          </div>
        </section>
      )}
      <Textarea aria-label="Assistant instructions" className="max-h-56 min-h-24" maxLength={MAX_INSTRUCTIONS} value={instructions ?? ""} disabled={creating || instructions === undefined} onChange={event => editInstructions(event.target.value)} />
    </SettingRow>
  );
  const [model, setModel] = useState(settings.defaultModel);
  const [mode, setMode] = useState<PermissionMode>(settings.defaultPermissionMode);
  const [folder, setFolder] = useState("");
  const [confirm, setConfirm] = useState<"reset" | "delete" | null>(null);
  const [modelOverride, setSessionModel] = useState<string>();
  const sessionModel = modelOverride ?? assistant?.model ?? settings.defaultModel;
  useEffect(() => {
    if (modelOverride === assistant?.model) setSessionModel(undefined);
  }, [assistant?.model, modelOverride]);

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
    // Its integrations, on the Mac or a paired phone. A private assistant's stay hidden.
    const ownHome = isOrdinary(assistant) && homeId === assistant.assistantId ? homeId : undefined;
    const erasure = "Erases the Nimis conversation, queue, watches, checklist, personal preferences and memory except holds. Disconnects managed MCP accounts. Reconnect to use them. Other threads and projects keep running.";
    const startNew = async () => {
      setCreating(true);
      try {
        await window.nimis.startNewSession(assistant.id, sessionModel, ...(draft === undefined ? [] : [draft]));
        toast.success("New session requested. Changes apply when the new session starts.");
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
        <SettingRow
          title="New session"
          description={`Now on ${providerLabel(assistant.provider)}. Keeps history, notes, checklist, watches and holds. Pick another agent’s model to switch. The new session uses ${permissionModeLabel(assistant.permissionMode, providerOfModel(sessionModel))}.`}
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
        <SettingRow title="Home folder" description="Its briefing (CLAUDE.md and AGENTS.md) and its notes. Change the briefing to change how it works.">
          <span className="block truncate font-mono text-xs" title={home}>
            {home}
          </span>
        </SettingRow>
        {ownHome && <AssistantAccounts key={JSON.stringify(["calendar", assistant.assistantId, assistant.id])}
          home={ownHome} primary={assistant.id} disabled={!!assistant.assistantDisabled} />}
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
        <div className="flex justify-end border-t px-4.5 py-3">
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
      const thread = await window.nimis.createAssistant({ profile: settings.assistantProfiles ? { name, instructions: instructions ?? "", assistantId: homeId } : undefined, model, permissionMode: mode, folder: home ? undefined : folder.trim() || undefined });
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
  const test = async () => {
    setSending(true);
    try {
      const saved = await window.nimis.getSettings();
      if (saved.ntfyTopic !== topic || saved.ntfyToken !== token) throw new Error("Check the saved topic and token before testing.");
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
        title="ntfy topic"
        description="Enter a topic to send alerts and test delivery. Subscribe to the same topic in the ntfy app."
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
      <SettingRow id="ntfy-token" title="Access token" description="Only for a topic that needs one. Switching servers clears the token.">
        <Input id="ntfy-token" type="password" className="font-mono text-xs" value={token} onChange={(e) => onToken(e.target.value)} />
      </SettingRow>
      <SettingRow
        compact
        id="quiet-hours"
        title="Phone quiet hours"
        description="Save routine updates for one recap. Immediate decisions and approved wake alarms still come through."
        details="Uses your Mac’s local time. Digests wait for both quiet hours and the attention mode to end. Changing or clearing the topic discards pending updates."
      >
        <Checkbox id="quiet-hours" checked={hours.enabled} onCheckedChange={v => onHours({ ...hours, enabled: v === true })} />
      </SettingRow>
      {hours.enabled && (
        <div className="grid grid-cols-2 gap-3 border-t px-4.5 py-3">
          {(["start", "end"] as const).map(key => (
            <label key={key} className="min-w-0 space-y-1 text-sm">
              {key === "start" ? "Start" : "End"} (Mac time)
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
  return { address: `${known ? state.url : "https://<your Mac's tailscale serve address>"}${path}`, known };
}

/**
 * A remote access token that can only ask the assistant (the voice shortcut's or the glasses'): make,
 * replace or turn it off. The token just made is shown this once, until it's turned off or replaced
 * (from another window, say), with `setup` saying where it goes. Nothing shows without remote access here.
 */
function RemoteTokenCard({ kind, title, intro, details, warning, tokenLabel, setup, children }: {
  kind: "voice" | "glasses";
  title: string;
  intro: string;
  details: ReactNode;
  warning: string;
  tokenLabel: string;
  setup: (state: RemoteAccessState) => ReactNode;
  /** More rows for the card, after the token's. */
  children?: ReactNode;
}) {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  const [made, setMade] = useState<{ token: string; createdAt: number } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    window.nimis.getRemoteAccess().then(setState, () => {});
    return window.nimis.onEvent((e) => {
      if (e.type === "remote-access-updated") setState(e.state);
    });
  }, []);
  if (!state) return null;

  const calls = kind === "voice"
    ? { create: () => window.nimis.createVoiceToken(), revoke: () => window.nimis.revokeVoiceToken() }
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

  return (
    <Card className="gap-0 py-0">
      <SettingRow
        title={title}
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
            <p className="mt-1.5 text-xs text-muted-foreground">Use the address your phone reaches Nimis at: your Mac's tailscale serve address, or the Tailnet address remote access shows.</p>
          </div>
        </div>
      )}
      {children}
    </Card>
  );
}

/**
 * Settings → Voice: the voice shortcut's token (see NimisApi.createVoiceToken). A Siri Shortcut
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
          <p>It reaches Nimis through remote access, so turn that on (Settings → Remote access) and reach it from your phone through Tailscale.</p>
          <p>The Shortcut waits up to 50 seconds for the reply. When the assistant takes longer, Siri says so, and the reply comes as a phone notification once it's done (when phone notifications are set up).</p>
          <p>The token only sends messages to the assistant; it can't do anything else in Nimis.</p>
        </>
      }
      warning="Remote access is off, so the shortcut can't reach Nimis. Turn it on in Settings → Remote access."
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
 * Settings → Voice: Even G2 glasses' token (see NimisApi.createGlassesToken). Even AI's Custom agent
 * sends what's asked after "Hey Even" to the assistant over remote access and shows the reply.
 */
export function GlassesCard({ recipient, children }: { recipient?: string; children?: ReactNode }) {
  return (
    <RemoteTokenCard
      kind="glasses"
      title={recipient ? `Even G2 glasses · ${recipient}` : "Even G2 glasses · Default assistant unavailable"}
      intro="Ask the assistant with “Hey Even”, even with your phone locked: Even AI's Custom agent sends the question to Nimis and shows the reply on the glasses."
      details={
        <>
          <p>It reaches Nimis through remote access, so turn that on (Settings → Remote access) and reach it from your phone through Tailscale.</p>
          <p>Nimis asks the assistant for a short, plain reply and cuts anything longer so the glasses can show it. When the assistant takes more than 50 seconds, the glasses say so, and the reply comes as a phone notification once it's done (when phone notifications are set up).</p>
          <p>The token only sends questions to the assistant; it can't do anything else in Nimis.</p>
        </>
      }
      warning="Remote access is off, so the glasses can't reach Nimis. Turn it on in Settings → Remote access."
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
    >
      {children}
    </RemoteTokenCard>
  );
}
