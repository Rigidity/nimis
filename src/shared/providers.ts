// The coding agents nimis can run threads with, and what each can do. The backend and the UI both
// decide by this, so a control a provider has no equivalent for is hidden or refused the same way.

/** Which coding agent runs a thread. Only a provider switch changes a thread's (see Backend.switchProvider). */
export type ProviderId = "claude" | "codex";

export interface ModelChoice {
  value: string;
  label: string;
}

/** Refresh a successful discovery hourly, retrying sooner when using bundled models. */
export function modelRefreshMs(models: ModelChoice[] | undefined): number {
  return (models?.length ? 60 : 5) * 60_000;
}

/** What a provider's sessions can do beyond the basics (send a message, stop a turn, approve a call). */
export interface ProviderCapabilities {
  /** Fork a thread from one of its replies (see src/shared/forks.ts). */
  fork: boolean;
  /** Compact the conversation when asked (the /compact command). */
  compact: boolean;
}

export interface ProviderInfo {
  id: ProviderId;
  /** The provider's name, as the UI shows it. */
  label: string;
  /** The agent's name, as messages to the user call it ("Claude", "Codex"). */
  agent: string;
  /** Its current models, best first. A thread can use a model that isn't listed (see modelOptions). */
  models: ModelChoice[];
  /** How its model ids start, so a model it doesn't list yet is still known to be its own. */
  modelPrefixes: string[];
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
      { value: "claude-opus-5-6", label: "Opus 5.6" },
      { value: "claude-sonnet-5-6", label: "Sonnet 5.6" },
      { value: "claude-haiku-5-5", label: "Haiku 5.5" },
    ],
    modelPrefixes: ["claude-"],
    defaultModel: "claude-opus-5-6",
    utilityModel: "claude-haiku-5-5",
    capabilities: { fork: true, compact: true },
  },
  codex: {
    id: "codex",
    label: "Codex",
    agent: "Codex",
    // The newest of each family Codex's app server lists (model/list), like Claude's list. Older ones
    // still work by id (see modelPrefixes).
    models: [
      { value: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
      { value: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      { value: "gpt-6.1-terra", label: "GPT-6.1-Terra" },
      { value: "gpt-6-luna", label: "GPT-6-Luna" },
    ],
    modelPrefixes: ["gpt-", "codex-", "o1", "o3", "o4"],
    defaultModel: "gpt-6.3-astra",
    utilityModel: "gpt-6-luna",
    capabilities: { fork: true, compact: true },
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

/** The provider threads used before nimis ran more than one, and the one an unknown model is taken for. */
export const DEFAULT_PROVIDER: ProviderId = "claude";

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

/** The provider that lists a model, or null for a model none of them lists. */
function listingProvider(model: string): ProviderId | null {
  return PROVIDER_IDS.find((id) => PROVIDERS[id].models.some((m) => m.value === model)) ?? null;
}

/** The provider whose model ids look like this one, for a model none of them lists. */
function prefixProvider(model: string): ProviderId | null {
  return PROVIDER_IDS.find((id) => PROVIDERS[id].modelPrefixes.some((prefix) => model.startsWith(prefix))) ?? null;
}

/** The provider a model belongs to: the one that lists it, the one its id looks like, or failing that DEFAULT_PROVIDER. */
export function providerOfModel(model: string | null | undefined): ProviderId {
  return (model && (listingProvider(model) ?? prefixProvider(model))) || DEFAULT_PROVIDER;
}

/**
 * Whether a thread on `provider` can use `model`: one it lists or whose id looks like its own, or one
 * that no provider claims (a model newer than nimis, say).
 */
export function modelFits(model: string, provider: ProviderId): boolean {
  const owner = listingProvider(model) ?? prefixProvider(model);
  return owner === null || owner === provider;
}

/**
 * The providers the user runs threads with (Settings.providers), as known ids in nimis's order; the
 * default provider when none are.
 */
export function enabledProviders(value: unknown): ProviderId[] {
  const given = Array.isArray(value) ? value : [];
  const ids = PROVIDER_IDS.filter((id) => given.includes(id));
  return ids.length ? ids : [DEFAULT_PROVIDER];
}

/** `model` if it belongs to one of `providers`, else the first one's own `kind` of model. */
export function enabledModel(model: string, providers: readonly ProviderId[], kind: "defaultModel" | "utilityModel"): string {
  return providers.includes(providerOfModel(model)) ? model : PROVIDERS[providers[0] ?? DEFAULT_PROVIDER][kind];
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

/** The provider a thread on `id` can continue on. */
export function otherProvider(id: ProviderId): ProviderId {
  return id === "claude" ? "codex" : "claude";
}

/** Every provider's listed models. */
export function allModels(): ModelChoice[] {
  return PROVIDER_IDS.flatMap((id) => PROVIDERS[id].models);
}

/**
 * Each of `providers`' models (every provider by default), by provider, keeping `current` selectable
 * when no provider lists it (set before the list changed, say): it goes with the provider it belongs
 * to (see providerOfModel), or the first one shown.
 */
export function modelGroups(current: string | null, providers: readonly ProviderId[] = PROVIDER_IDS, codexModels?: ModelChoice[]): { provider: ProviderId; models: ModelChoice[] }[] {
  const choices = (id: ProviderId) => id === "codex" && codexModels?.length ? codexModels : PROVIDERS[id].models;
  const unlisted = current && !PROVIDER_IDS.some((id) => choices(id).some((m) => m.value === current)) ? current : null;
  const owner = providerOfModel(unlisted);
  const home = providers.includes(owner) ? owner : providers[0];
  return providers.map((provider) => ({
    provider,
    models: [...choices(provider), ...(unlisted && provider === home ? [{ value: unlisted, label: unlisted }] : [])],
  }));
}

/** modelGroups as one list for a select, each named with its agent when there's more than one ("Codex · GPT-5.5"). */
export function modelOptions(current: string | null, providers: readonly ProviderId[] = PROVIDER_IDS, codexModels?: ModelChoice[]): ModelChoice[] {
  return modelGroups(current, providers, codexModels).flatMap(({ provider, models }) =>
    models.map(({ value, label }) => ({ value, label: providers.length > 1 ? `${agentName(provider)} · ${label}` : label })),
  );
}

/** A readable name for a model id, falling back to the id itself. */
export function modelLabel(id: string, codexModels?: ModelChoice[]): string {
  return codexModels?.find((m) => m.value === id)?.label ?? allModels().find((m) => m.value === id)?.label ?? id;
}
