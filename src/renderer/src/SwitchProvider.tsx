import { useEffect, useRef, useState } from "react";
import { accountLabel, accountsOf } from "@shared/accounts";
import { providerLabel, type ProviderId } from "@shared/providers";
import { permissionModeLabel, type EffortLevel, type ProviderSwitchPreview, type Settings, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { accessDescription } from "./accessDescription";
import { errorText } from "./errors";
import { type Missing, useFirstLoad } from "./firstLoad";
import { LoadFailure } from "./LoadFailure";
import { machineOf } from "./pairedApi";
import { EffortSelect, ModelSelect, SettingWarning } from "./FormParts";
import { useThreadQueue } from "./state";

/** Confirms moving the thread to another provider (NimisApi.switchProvider), showing what it will run with there. */
export function SwitchProviderDialog({ thread, to, settings, onClose }: { thread: Thread; to: ProviderId; settings: Settings; onClose: () => void }) {
  const [preview, setPreview] = useState<ProviderSwitchPreview | null>(null);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<EffortLevel>();
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const { missing, first } = useFirstLoad();
  const had = useRef(false);

  // Again whenever the thread changes, since a turn can start or end under the dialog.
  useEffect(() => {
    let live = true;
    first.load = () => void window.nimis.previewProviderSwitch(thread.id, to).then(
      (p) => {
        if (!live) return;
        had.current = true;
        setPreview(p);
        setError(null);
        first.clear();
      },
      (err) => {
        if (!live) return;
        if (had.current) setError(errorText(err));
        else first.failed(err);
      },
    );
    first.load();
    return () => {
      live = false;
    };
  }, [thread, to]);

  const submit = async () => {
    if (!preview) return;
    setSwitching(true);
    setError(null);
    try {
      await window.nimis.switchProvider(thread.id, { provider: to, model: model ?? preview.model, effort: effort ?? thread.effort });
      onClose();
    } catch (err) {
      setError(errorText(err));
      setSwitching(false);
    }
  };

  return (
    <SwitchProviderView thread={thread} to={to} settings={settings} preview={preview} missing={missing} model={model} effort={effort} onModel={setModel} onEffort={setEffort}
      queued={useThreadQueue(thread.id)?.items.length ?? 0} error={error} switching={switching} onSubmit={() => void submit()} onClose={onClose} />
  );
}

export function SwitchProviderView({ thread, to, settings, preview, missing, model, effort, onModel, onEffort, queued, error, switching, onSubmit, onClose }: {
  thread: Thread; to: ProviderId; settings: Settings; preview: ProviderSwitchPreview | null;
  /** Why there is no preview, if it failed to load. */
  missing: Missing | null;
  model?: string; effort?: EffortLevel; onModel: (model: string) => void; onEffort: (effort: EffortLevel) => void;
  queued: number; error: string | null; switching: boolean; onSubmit: () => void; onClose: () => void;
}) {
  const name = providerLabel(to);
  const ports = thread.listeningPorts ?? [];
  const there = machineOf(thread.id);
  const problem = error ?? (switching ? null : preview?.blocked);
  return (
    <Dialog open onOpenChange={(open) => !open && !switching && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogTitle>Continue in {name}</DialogTitle>
        <DialogDescription>
          Same folder, branch and timeline. Your next message starts a new {name} session with your instructions, recent messages and the state of the branch. Earlier tool output and attachments stay in the timeline only.{there && ` It runs on ${there}, with the sign-in and usage there.`}
        </DialogDescription>
        {!preview && (missing
          ? <div className="text-sm"><LoadFailure text={`Couldn't check what this thread would run with. ${missing.reason}`} retry={missing.retry} /></div>
          : <p role="status" className="text-sm text-muted-foreground">Loading…</p>)}
        {preview && (
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-3 text-sm">
            <span className="text-muted-foreground">Model</span>
            <ModelSelect value={model ?? preview.model} onChange={onModel} providers={[to]} />
            {preview.account && accountsOf(to, settings.accounts).length > 1 && (
              <>
                <span className="text-muted-foreground">Account</span>
                <span className="min-w-0 truncate">{accountLabel(preview.account, settings.accounts)}</span>
              </>
            )}
            <span className="text-muted-foreground">Effort</span>
            <EffortSelect value={effort ?? thread.effort} onChange={onEffort} />
            <span className="self-start text-muted-foreground">Permissions</span>
            <div>
              {permissionModeLabel(thread.permissionMode)}
              <p className="text-xs text-muted-foreground">{accessDescription(to, thread.permissionMode, settings.bypassAsks)}</p>
            </div>
            {queued > 0 && (
              <>
                <span className="text-muted-foreground">Queue</span>
                <span>{queued === 1 ? "1 message stays queued" : `${queued} messages stay queued`}</span>
              </>
            )}
            {ports.length > 0 && (
              <>
                <span className="text-muted-foreground">Servers</span>
                <span>Stops what this session is running on {ports.length === 1 ? "port" : "ports"} {ports.join(", ")}</span>
              </>
            )}
          </div>
        )}
        {problem && <div role="alert" className="text-sm"><SettingWarning>{problem}</SettingWarning></div>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={switching}>Cancel</Button>
          <Button onClick={onSubmit} disabled={!preview || !!preview.blocked || switching}>Continue in {name}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
