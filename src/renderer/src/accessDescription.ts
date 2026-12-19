import type { ProviderId } from "@shared/providers";
import { BYPASS_ASKS, type BypassAsks, type PermissionMode } from "@shared/types";

export function accessDescription(provider: ProviderId, mode: PermissionMode, bypass: BypassAsks) {
  const shared = " Shared changes, including assistant browser profiles and recurring follow-ups, apply without review.";
  const policy = BYPASS_ASKS.find(option => option.value === bypass)?.label;
  if (provider === "codex") {
    switch (mode) {
      case "plan": return "Read-only sandbox with network access. Codex can ask to go beyond it.";
      case "default": return "Workspace writes and network access. Codex asks before commands outside known safe reads.";
      case "acceptEdits": return "Workspace edits and network access. Codex can apply local edits without asking.";
      case "auto": return "Workspace writes and network access without asking. Codex asks before escalation.";
      case "bypassPermissions": return `Full system and network access. Sandbox requests follow Settings · ${policy}.${shared}`;
    }
  }
  switch (mode) {
    case "plan": return "Claude can explore in read-only mode.";
    case "default": return "Claude asks before tools that need approval.";
    case "acceptEdits": return "Claude can apply edits without asking.";
    case "auto": return "Claude uses its classifier to decide which actions need approval.";
    case "bypassPermissions": return "Claude skips normal permission prompts. Safety and sandbox checks follow Settings · " +
      policy + "." +
      (bypass === "approve" ? " This allows deletion of the home folder or filesystem root." : "") + shared;
  }
}
