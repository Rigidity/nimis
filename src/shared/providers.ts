// The coding agents nimis can run threads with, and what each can do. The backend and the UI both
// decide by this, so a control a provider has no equivalent for is hidden or refused the same way.

/** Which coding agent runs a thread. A thread's provider is fixed when it's created. */
export type ProviderId = "claude";

export interface ModelChoice {
  value: string;
  label: string;
}

/** What a provider's sessions can do beyond the basics (send a message, stop a turn, approve a call). */
export interface ProviderCapabilities {
  /** Fork a thread from one of its replies (see src/shared/forks.ts). */
  fork: boolean;
  /** Sub-agents and background tasks the session reports, which can be stopped or moved to the background. */
  tasks: boolean;
  /** Fold a message into the running turn (steering) rather than waiting for it to end. */
  steer: boolean;
  /** Change the permission mode of a live session. */
  livePermissionMode: boolean;
  /** Compact the conversation when asked (the /compact command). */
  compact: boolean;
  /** Read the session's own transcript, so a turn cut off by a restart resumes without repeating messages. */
  transcript: boolean;
}

export interface ProviderInfo {
  id: ProviderId;
  /** The provider's name, as the UI shows it. */
  label: string;
  /** The agent's name, as messages to the user call it ("Claude", "Codex"). */
  agent: string;
  /** Its current models, best first. A thread can use a model that isn't listed (see modelOptions). */
  models: ModelChoice[];
  /** The model new threads use until the user picks one. */
  defaultModel: string;
  /** A fast, cheap model for one-shot calls such as naming threads. */
  utilityModel: string;
  capabilities: ProviderCapabilities;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    agent: "Claude",
    models: [
      { value: "claude-fable-5-2", label: "Fable 5.2" },
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { value: "claude-haiku-5-5", label: "Haiku 5.5" },
    ],
    defaultModel: "claude-opus-5-5",
    utilityModel: "claude-haiku-5-5",
    capabilities: { fork: true, tasks: true, steer: true, livePermissionMode: true, compact: true, transcript: true },
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

/** The provider threads used before nimis ran more than one, and the one an unknown model is taken for. */
export const DEFAULT_PROVIDER: ProviderId = "claude";

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

/** The provider that lists a model, or null for a model none of them lists. */
export function listingProvider(model: string): ProviderId | null {
  return PROVIDER_IDS.find((id) => PROVIDERS[id].models.some((m) => m.value === model)) ?? null;
}

/** The provider a model belongs to: the one that lists it, or failing that DEFAULT_PROVIDER. */
export function providerOfModel(model: string | null | undefined): ProviderId {
  return (model && listingProvider(model)) || DEFAULT_PROVIDER;
}

/** Whether a thread on `provider` can use `model`: one it lists, or one no provider lists (a model newer than nimis, say). */
export function modelFits(model: string, provider: ProviderId): boolean {
  const listed = listingProvider(model);
  return listed === null || listed === provider;
}

export function providerLabel(id: ProviderId): string {
  return PROVIDERS[id]?.label ?? id;
}

/** What a provider's agent is called in messages to the user. */
export function agentName(id: ProviderId): string {
  return PROVIDERS[id]?.agent ?? id;
}

export function capabilities(id: ProviderId): ProviderCapabilities {
  return PROVIDERS[id].capabilities;
}

/** Every listed model of the given providers, labelled with its provider when there's more than one. */
export function allModels(providers: readonly ProviderId[] = PROVIDER_IDS): (ModelChoice & { provider: ProviderId })[] {
  return providers.flatMap((id) => PROVIDERS[id].models.map((m) => ({ ...m, provider: id })));
}

/**
 * Model choices for a picker: those of `providers` (every provider by default), each named with its
 * agent when there's more than one ("Codex · GPT-5.5"), keeping `current` selectable when it isn't
 * in the list (set before the list changed, say).
 */
export function modelOptions(current: string | null, providers: readonly ProviderId[] = PROVIDER_IDS): { value: string; label: string }[] {
  const models = allModels(providers).map(({ value, label, provider }) => ({ value, label: providers.length > 1 ? `${agentName(provider)} · ${label}` : label }));
  return !current || models.some((m) => m.value === current) ? models : [...models, { value: current, label: current }];
}

/** A readable name for a model id, falling back to the id itself. */
export function modelLabel(id: string): string {
  return allModels().find((m) => m.value === id)?.label ?? id;
}
