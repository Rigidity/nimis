import { Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { providerLabel } from "@shared/providers";
import { type PermissionMode, type Settings, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { showError } from "./errors";
import { ModelSelect, PermissionSelect, SettingRow } from "./FormParts";

/**
 * Settings → Assistant: sets up the user's long-lived assistant (see Thread.assistant), or, once it's
 * there, says where it lives and opens it.
 */
export function AssistantCard({ settings, assistant, folder: home, onOpenThread }: { settings: Settings; assistant: Thread | undefined; folder: string | undefined; onOpenThread: (threadId: string) => void }) {
  const [model, setModel] = useState(settings.defaultModel);
  const [mode, setMode] = useState<PermissionMode>(settings.defaultPermissionMode);
  const [folder, setFolder] = useState("");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!assistant) void window.nimis.assistantFolder().then((f) => setFolder((typed) => typed || f));
  }, [assistant]);

  if (assistant) {
    return (
      <Card className="gap-0 py-0">
        <SettingRow title="Agent" description="Switching it needs a new session, which a later version will hand over to.">
          <span className="text-sm">{providerLabel(assistant.provider)}</span>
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
      const thread = await window.nimis.createAssistant({ model, permissionMode: mode, folder: folder.trim() || undefined });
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
      <SettingRow id="assistant-folder" title="Home folder" description="Made, as a git repository, if it isn't one. Its briefing and notes go here.">
        <Input id="assistant-folder" className="font-mono text-xs" value={folder} onChange={(e) => setFolder(e.target.value)} />
      </SettingRow>
      <div className="flex justify-end border-t px-4.5 py-3">
        <Button size="sm" onClick={() => void create()} disabled={creating}>
          <Sparkles /> Set up the assistant
        </Button>
      </div>
    </Card>
  );
}
