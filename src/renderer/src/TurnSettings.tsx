import { effortLabel, modelLabel, permissionModeLabel, type Thread } from "@shared/types";
import { useCodexModels } from "./codexModels";

export function TurnSettings({ thread }: { thread: Pick<Thread, "activeSettings" | "model" | "effort" | "permissionMode" | "provider"> }) {
  const models = useCodexModels();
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
      {policy && "Nimis checks the new limits now. Stop this turn to end the current Codex access."}
    </div>
  );
}
