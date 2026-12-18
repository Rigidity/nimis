import type { ProviderId } from "@shared/providers";
import { BYPASS_ASKS, type BypassAsks, type PermissionMode } from "@shared/types";

export function accessDescription(provider: ProviderId, mode: PermissionMode, bypass: BypassAsks) {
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
