import { isBusy, effortLabel, modelLabel, permissionModeLabel, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { interruptThread } from "./threadActions";
import { useCodexModels } from "./codexModels";

export function TurnSettings({ thread, paired }: { paired?: boolean; thread: Pick<Thread, "id" | "status" | "permissionChange" | "activeSettings" | "model" | "effort" | "permissionMode" | "provider"> }) {
  const models = useCodexModels();
  if (thread.permissionChange) {
    const { from, to } = thread.permissionChange;
    // Two distinct modes on an older desktop can both map to Auto here.
    if (paired && from === to) return (
      <p role="status" className="mb-2 text-xs wrap-anywhere text-warning">
        Waiting for Claude to confirm a permission change. Previous access may still apply.
      </p>
    );
    return (
      <p role="status" className="mb-2 text-xs wrap-anywhere text-warning">
        Waiting for Claude to confirm {permissionModeLabel(from, "claude")} → {permissionModeLabel(to, "claude")}. Previous access may still apply.
      </p>
    );
  }
  if (thread.provider === "claude" && isBusy(thread.status)) {
    return <p className="mb-2 text-xs text-muted-foreground">Model and effort changes apply to subsequent Claude requests.</p>;
  }
  const active = thread.activeSettings;
  if (!active) return null;
  const policy = active.permissionMode !== thread.permissionMode;
  const changes = [
    active.model !== thread.model && `Model: ${modelLabel(active.model ?? "Default", models)} → ${modelLabel(thread.model ?? "Default", models)}`,
    active.effort !== thread.effort && `Effort: ${effortLabel(active.effort)} → ${effortLabel(thread.effort)}`,
    policy && `Sandbox: ${permissionModeLabel(active.permissionMode, thread.provider)} → ${permissionModeLabel(thread.permissionMode, thread.provider)}`,
  ].filter(Boolean);
  if (!changes.length) return null;
  return (
    <div role="status" className="mb-2 text-xs wrap-anywhere text-warning">
      <strong>Current turn → Next turn</strong>
      {changes.map(change => <div key={String(change)}>{change}</div>)}
      {policy && (
        <div className="flex flex-wrap items-center gap-2">
          Nimis approval rules can change immediately. Codex applies the selected policy next turn. Stop this turn to end the current Codex access.
          {!paired && <Button size="sm" variant="outline" type="button" onClick={() => void interruptThread(thread.id)}>Stop this turn</Button>}
        </div>
      )}
    </div>
  );
}
