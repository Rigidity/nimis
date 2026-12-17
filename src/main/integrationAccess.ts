// Only trusted adapters can classify operations and bind a handler to a particular
// account. MCP hints and model-supplied arguments cannot establish either.
export interface IntegrationGrant {
  service: string;
  accountId: string;
  serverId: string;
  tool: string;
  operation: "availability" | "read" | "write";
}

export interface IntegrationBinding extends IntegrationGrant {
  assistantId: string;
}

export interface IntegrationPolicy {
  /** Resolved from the live assistant home. Missing homes return no access. */
  assistantId: string;
  grants: readonly IntegrationGrant[];
  /** null explicitly inherits. An unresolved caller or role must deny access. */
  caller: readonly IntegrationGrant[] | null;
  role: readonly IntegrationGrant[] | null;
}

export interface IntegrationAccess<T> extends IntegrationPolicy {
  /** Only active, account-bound adapters. Never include a default account. */
  available: readonly (IntegrationBinding & { invoke: () => Promise<T> })[];
}

const unavailable = "This integration is unavailable or no longer allowed.";

/** Use the same intersection for worker previews and dispatch. Operations are
 * independent, so access to free/busy never implies access to event details. */
function resolveIntegration<T extends IntegrationBinding>(binding: IntegrationBinding, access: IntegrationPolicy & { available: readonly T[] }) {
  const { assistantId, service, accountId, serverId, tool, operation } = binding;
  if (assistantId !== access.assistantId || ![assistantId, service, accountId, serverId, tool].every(
    id => typeof id === "string" && id.trim().length > 0,
  ) || !["availability", "read", "write"].includes(operation)) return undefined;
  const matches = (g: IntegrationGrant) => g.service === service && g.accountId === accountId
    && g.serverId === serverId && g.tool === tool && g.operation === operation;
  if (!access.grants.some(matches) || (access.caller !== null && !access.caller.some(matches))
    || (access.role !== null && !access.role.some(matches))) return undefined;
  const adapters = access.available.filter(a => a.assistantId === assistantId && matches(a));
  return adapters.length === 1 ? adapters[0] : undefined;
}

export function allowsIntegration(binding: IntegrationBinding, access: IntegrationPolicy & { available: readonly IntegrationBinding[] }): boolean {
  return !!resolveIntegration(binding, access);
}

/** Resolve again after approvals, including on cached calls and retries. No
 * await between reading policy, selecting the live adapter and starting it. */
export async function invokeIntegration<T>(binding: IntegrationBinding, current: () => IntegrationAccess<T> | undefined): Promise<T> {
  const access = current();
  const adapter = access && resolveIntegration(binding, access);
  if (!adapter) throw new Error(unavailable);
  return adapter.invoke();
}

/** Call before launching or resuming a worker. Neither provider currently
 * guarantees that ambient tools can be narrowed to an account or operation. */
export function assertProviderAccess(mode: "unrestricted" | "restricted"): void {
  if (mode !== "unrestricted") throw new Error("This provider cannot enforce restrictions on inherited tools. Dispatch refused.");
}
