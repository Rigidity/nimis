import { BellRing, RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { providerLabel } from "@shared/providers";
import { type PermissionMode, type Settings, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { showError } from "./errors";
import { ModelSelect, PermissionSelect, SettingRow } from "./FormParts";

/**
 * Settings → Assistant: sets up the user's long-lived assistant (see Thread.assistant), or, once it's
 * there, says where it lives and opens it.
 */
/** `home`: the assistant's home folder, once it has one (it stays there, even when the assistant is deleted and set up again). */
export function AssistantCard({ settings, assistant, home, onOpenThread }: { settings: Settings; assistant: Thread | undefined; home: string | undefined; onOpenThread: (threadId: string) => void }) {
  const [model, setModel] = useState(settings.defaultModel);
  const [mode, setMode] = useState<PermissionMode>(settings.defaultPermissionMode);
  const [folder, setFolder] = useState("");
  const [creating, setCreating] = useState(false);
  const [sessionModel, setSessionModel] = useState(assistant?.model ?? settings.defaultModel);

  useEffect(() => {
    if (!assistant && !home) void window.nimis.assistantFolder().then((f) => setFolder((typed) => typed || f));
  }, [assistant, home]);

  if (assistant) {
    const startNew = async () => {
      setCreating(true);
      try {
        await window.nimis.startNewSession(assistant.id, sessionModel);
        toast.success("The assistant is updating its notes; the new session starts when it's done.");
      } catch (err) {
        showError(err);
      } finally {
        setCreating(false);
      }
    };
    return (
      <Card className="gap-0 py-0">
        <SettingRow
          title="New session"
          description={`Now on ${providerLabel(assistant.provider)}. A new session leaves the conversation behind, keeping its notes; pick another agent's model to switch to it.`}
          details={
            <>
              <p>Before the new session starts, the current one is asked to bring its notes up to date. The new one reads them and gets a list of the threads it's watching.</p>
              <p>A long conversation costs more each turn and gets compacted; a new session starts clean.</p>
            </>
          }
        >
          <div className="flex items-center gap-2">
            <ModelSelect value={sessionModel} onChange={setSessionModel} providers={settings.providers} />
            <Button size="sm" variant="outline" onClick={() => void startNew()} disabled={creating}>
              <RotateCcw /> Start
            </Button>
          </div>
        </SettingRow>
        <SettingRow title="Home folder" description="Its briefing (CLAUDE.md and AGENTS.md) and its notes. Change the briefing to change how it works.">
          <span className="truncate font-mono text-xs" title={home}>
            {home}
          </span>
        </SettingRow>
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
      const thread = await window.nimis.createAssistant({ model, permissionMode: mode, folder: home ? undefined : folder.trim() || undefined });
      onOpenThread(thread.id);
    } catch (err) {
      showError(err);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Card className="gap-0 py-0">
      <SettingRow title="Model" description="Also picks the agent it runs with.">
        <ModelSelect value={model} onChange={setModel} providers={settings.providers} />
      </SettingRow>
      <SettingRow title="Permissions" description="How its own tool calls are handled. The threads it starts can't have more.">
        <PermissionSelect value={mode} onChange={setMode} />
      </SettingRow>
      {home ? (
        <SettingRow title="Home folder" description="Where it lived before, with its briefing and notes. It's set up there again.">
          <span className="truncate font-mono text-xs" title={home}>
            {home}
          </span>
        </SettingRow>
      ) : (
        <SettingRow id="assistant-folder" title="Home folder" description="An empty folder, or a git repository. Made, as a git repository, if it isn't one; its briefing and notes go here.">
          <Input id="assistant-folder" className="font-mono text-xs" value={folder} onChange={(e) => setFolder(e.target.value)} />
        </SettingRow>
      )}
      <div className="flex justify-end border-t px-4.5 py-3">
        <Button size="sm" onClick={() => void create()} disabled={creating}>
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
export function PhoneNotificationsCard({ topic, token, onTopic, onToken }: { topic: string; token: string; onTopic: (v: string) => void; onToken: (v: string) => void }) {
  const [sending, setSending] = useState(false);
  const test = async () => {
    setSending(true);
    try {
      await window.nimis.testNotification(topic, token);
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
        title="Phone notifications"
        description="The ntfy topic the assistant notifies you on. Subscribe to it in the ntfy app."
        details={
          <>
            <p>The assistant decides when something is worth a notification: work you asked for is done, or something needs you.</p>
            <p>Anyone who knows a topic's name can read it on ntfy.sh, so make it hard to guess, or use your own ntfy server and an access token.</p>
            <p>To reach the iPhone app while the phone is locked, your own server needs <code>upstream-base-url: "https://ntfy.sh"</code> in its config; ntfy.sh passes the wake-up on to Apple.</p>
          </>
        }
      >
        <Input id="ntfy-topic" className="font-mono text-xs" placeholder="https://ntfy.sh/your-topic" value={topic} onChange={(e) => onTopic(e.target.value)} />
      </SettingRow>
      <SettingRow id="ntfy-token" title="Access token" description="Only for a topic that needs one.">
        <Input id="ntfy-token" type="password" className="font-mono text-xs" value={token} onChange={(e) => onToken(e.target.value)} />
      </SettingRow>
      <div className="flex justify-end border-t px-4.5 py-3">
        <Button size="sm" variant="outline" onClick={() => void test()} disabled={sending || !topic.trim()}>
          <BellRing /> Send a test
        </Button>
      </div>
    </Card>
  );
}
