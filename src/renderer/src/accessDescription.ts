import type { ProviderId } from "@shared/providers";
import { BYPASS_ASKS, type BypassAsks, permissionModeDescription, type PermissionMode } from "@shared/types";

export function accessDescription(provider: ProviderId, mode: PermissionMode, bypass: BypassAsks) {
  if (mode !== "bypassPermissions") return permissionModeDescription(mode, provider);
  const shared = " Shared changes, including assistant browser profiles and recurring follow-ups, apply without review.";
  const policy = BYPASS_ASKS.find(option => option.value === bypass)?.label;
  if (provider === "codex") return `Full system and network access. Sandbox requests follow Settings · ${policy}.${shared}`;
  return "Claude skips normal permission prompts. Safety and sandbox checks follow Settings · " +
    policy + "." +
    (bypass === "approve" ? " This allows deletion of the home folder or filesystem root." : "") + shared;
}
