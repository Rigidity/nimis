import { PromptInputTools } from "@/components/ai-elements/prompt-input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { touchScreen } from "./narrow";
import { memo } from "react";
import { EffortSelect, PermissionSelect } from "./FormParts";
import { setEffort, setPermissionMode } from "./threadActions";
import { effortLabel, modelLabel, permissionModeLabel, type PermissionMode, type Thread } from "@shared/types";
import { useCodexModels } from "./codexModels";
import { PendingTooltip, pillTrigger, type PendingOption } from "./OptionSelect";
import { cn } from "@/lib/utils";

export type ComposerSettings = Pick<Thread, "provider" | "model" | "permissionMode" | "effort" | "activeSettings" | "permissionChange">;

function shortMode(mode: PermissionMode) {
  return mode === "bypassPermissions" ? "Bypass" : mode === "auto" ? "Auto" : "Plan";
}

function nextTurn(setting: string, from: string, to: string): PendingOption {
  return { label: `${from} → ${to}`, hint: `${setting} this turn: ${from}. Next turn: ${to}.` };
}

function usePendingSettings(thread: ComposerSettings, legacyPolicyChange = false, control = true) {
  const models = useCodexModels();
  const active = thread.provider === "codex" ? thread.activeSettings : undefined;
  const pending: { permission?: PendingOption; effort?: PendingOption; model?: PendingOption } = {};
  if (thread.permissionChange) {
    const { from, to } = thread.permissionChange;
    // Different modes on older desktops can both map to Auto.
    const change = from === to ? "a permission change" : `${permissionModeLabel(from, "claude")} → ${permissionModeLabel(to, "claude")}`;
    pending.permission = {
      label: from === to ? "Pending…" : `${shortMode(from)} → ${shortMode(to)}…`,
      hint: `Waiting for Claude to confirm ${change}. Previous access may still apply.`,
    };
  } else if (active && (legacyPolicyChange || active.permissionMode !== thread.permissionMode)) {
    const from = active.permissionMode;
    const to = thread.permissionMode;
    const policy = legacyPolicyChange ? "The permission change applies next turn."
      : nextTurn("Sandbox", permissionModeLabel(from, "codex"), permissionModeLabel(to, "codex")).hint;
    pending.permission = {
      label: legacyPolicyChange ? "Pending…" : `${shortMode(from)} → ${shortMode(to)}`,
      hint: `${policy} Nimis approval rules can change immediately. Codex keeps its current access until this turn ends. ${control ? "The composer’s Stop button ends the turn." : "Use Stop on the controlling desktop to end the turn."}`,
    };
  }
  if (active && active.effort !== thread.effort) pending.effort = nextTurn("Effort", effortLabel(active.effort), effortLabel(thread.effort));
  if (active && active.model !== thread.model) {
    pending.model = nextTurn("Model", modelLabel(active.model ?? "Default", models), modelLabel(thread.model ?? "Default", models));
  }
  return pending;
}

function PendingStatus({ pending }: { pending: ReturnType<typeof usePendingSettings> }) {
  return <span role="status" className="sr-only">{Object.values(pending).map(item => item.hint).join(" ")}</span>;
}

function PendingPill({ option }: { option: PendingOption }) {
  const style = cn(pillTrigger, "inline-flex items-center border text-warning");
  const label = <span className="truncate">{option.label}</span>;
  if (typeof window !== "undefined" && touchScreen()) {
    return (
      <Popover>
        <PopoverTrigger className={style} aria-label={option.hint}>{label}</PopoverTrigger>
        <PopoverContent className="text-sm wrap-anywhere">{option.hint}</PopoverContent>
      </Popover>
    );
  }
  return (
    <PendingTooltip option={option}>
      <span tabIndex={0} role="group" aria-label={option.hint} className={style}>{label}</span>
    </PendingTooltip>
  );
}

export function PairedSettings({ thread, legacyPolicyChange, control }: { thread: ComposerSettings; legacyPolicyChange?: boolean; control: boolean }) {
  const pending = usePendingSettings(thread, legacyPolicyChange, control);
  return (
    <>
      <PendingStatus pending={pending} />
      {Object.keys(pending).length > 0 && (
        <div className="mx-auto flex w-full max-w-3xl flex-wrap gap-1 p-3">
          {Object.entries(pending).map(([key, option]) => <PendingPill key={key} option={option} />)}
        </div>
      )}
    </>
  );
}

export const ComposerOptions = memo(function ComposerOptions(props: ComposerSettings & { threadId: string }) {
  const pending = usePendingSettings(props);
  return (
    <PromptInputTools className={cn("min-w-0", (pending.permission || pending.model || pending.effort) && "flex-wrap")}>
      <PendingStatus pending={pending} />
      <PermissionSelect provider={props.provider} pill pending={pending.permission} value={props.permissionMode} onChange={(mode) => void setPermissionMode(props.threadId, mode)} />
      <EffortSelect pill pending={pending.effort} value={props.effort} onChange={(effort) => void setEffort(props.threadId, effort)} />
      {pending.model && <PendingPill option={pending.model} />}
    </PromptInputTools>
  );
});
