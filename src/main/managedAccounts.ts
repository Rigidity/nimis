import { randomUUID } from "node:crypto";
import type { IntegrationChoice } from "@shared/assistantIntegrations";
import { z } from "zod";
import type { Backend } from "./backend";
import type { PromptTemplate } from "@shared/templates";
import type { Thread } from "@shared/types";
import { allowsIntegration, invokeIntegration, type IntegrationPolicy, type IntegrationBinding } from "./integrationAccess";
import { callManagedMcp } from "./managedMcp";
import type { AgentTool } from "./runner";

export type AccountKey = Omit<IntegrationBinding, "tool" | "operation">;
export type LiveIntegrationPolicy = () => IntegrationPolicy | undefined;

/** Pin the role selected at launch. A template grants no access itself.
 * The caller supplies live grants for this exact delegation. */
export function roleIntegrationPolicy(
  backend: Pick<Backend, "workerRoles">, callerId: string, projectId: string,
  { id, updatedAt }: Pick<PromptTemplate, "id" | "updatedAt">, current: LiveIntegrationPolicy,
): LiveIntegrationPolicy {
  return () => {
    try {
      const eligible = backend.workerRoles(callerId, projectId);
      if (!eligible.some(role => role.id === id && role.updatedAt === updatedAt)) return undefined;
      const policy = current();
      return policy && Array.isArray(policy.caller) && Array.isArray(policy.role) ? policy : undefined;
    } catch {
      // A caller removed during setup or between calls is no longer eligible.
      return undefined;
    }
  };
}

/** Trusted adapter definitions only. Use separate remote tool names for separate
 * operations. Never include account, routing or access selectors in the shape.
 * A server that cannot enforce this with an account-scoped token is unsupported. */
interface ManagedTool {
  name: string;
  description: string;
  operation: IntegrationBinding["operation"];
  shape: z.ZodRawShape;
}

interface Registration {
  assistantId: string;
  primaryId: string;
  choices: IntegrationChoice[];
  endpoint: string;
  token: string;
  tools: readonly ManagedTool[];
  lifetime: AbortController;
}

function keyOf({ assistantId, service, accountId, serverId }: AccountKey): string {
  return JSON.stringify([assistantId, service, accountId, serverId]);
}

/** Backend only. Credentials live for one registration, never in a tool,
 * provider config or settings. A restart requires explicit reconnection. */
export class ManagedAccounts {
  readonly #accounts = new Map<string, Registration>();

  constructor(private readonly store: {
    getAssistantThread(id: string): Pick<Thread, "id" | "assistant" | "assistantId" | "projectId"> | undefined;
  }) {}

  private primaryId(id: string) {
    // The no-argument Store lookup selects the default home. Never use it here.
    if (!id) return;
    const primary = this.store.getAssistantThread(id);
    return primary?.assistant === true && primary.assistantId === id && primary.projectId === id
      && (!("privacy" in primary) || primary.privacy === "ordinary")
      && (!("nimisLookupOnly" in primary) || primary.nimisLookupOnly === false)
      ? primary.id : undefined;
  }

  choices(assistantId: string, primaryId: string): IntegrationChoice[] {
    if (!primaryId || this.primaryId(assistantId) !== primaryId) return [];
    return [...this.#accounts.values()].flatMap(entry =>
      entry.primaryId === primaryId && entry.assistantId === assistantId ? entry.choices.map(choice => ({ ...choice })) : []);
  }

  register(account: AccountKey, endpoint: string, token: string, tools: readonly ManagedTool[]): void {
    const { assistantId, service, accountId, serverId } = account;
    const key = keyOf(account);
    const primaryId = this.primaryId(assistantId);
    if (![assistantId, service, accountId, serverId].every(id => typeof id === "string" && id.trim())
      || !primaryId || this.#accounts.has(key) || typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)
      || !tools.length || new Set(tools.map(t => t.name)).size !== tools.length) {
      throw new Error("Invalid or duplicate managed account.");
    }
    const url = URL.parse(endpoint);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("An HTTPS MCP endpoint without credentials, query or fragment is required.");
    }
    const choices = tools.map(({ name, operation }) => {
      if (![service, accountId, serverId, name].every(value => typeof value === "string"
          && /^[a-zA-Z0-9_@.-]{1,100}$/.test(value) && !value.includes(token))
          || !["availability", "read", "write"].includes(operation)) throw new Error("Invalid managed tool.");
      return { id: randomUUID(), service, accountId, serverId, tool: name, operation };
    });
    this.#accounts.set(key, {
      assistantId, primaryId, choices,
      endpoint: url.href, token, lifetime: new AbortController(),
      tools: tools.map(({ name, description, operation, shape }) => ({ name, description, operation, shape: { ...shape } })),
    });
  }

  revoke(account: AccountKey): void {
    const key = keyOf(account);
    const entry = this.#accounts.get(key);
    this.#accounts.delete(key);
    entry?.lifetime.abort();
  }

  /** One account's effective tools. Cached handlers cannot follow a reconnect,
   * even when the replacement has the same IDs. Resolve policy from the live
   * caller and role at every use, including after the MCP handshake. */
  tools(account: AccountKey, current: LiveIntegrationPolicy): AgentTool[] {
    const { assistantId, service, accountId, serverId } = account;
    const key = keyOf(account);
    const entry = this.#accounts.get(key);
    if (!entry) return [];
    const signal = entry.lifetime.signal;
    const access = () => !signal.aborted && this.primaryId(assistantId) === entry.primaryId ? current() : undefined;
    return entry.tools.flatMap(({ name, description, operation, shape }) => {
      const binding = { assistantId, service, accountId, serverId, tool: name, operation };
      const schema = z.strictObject(shape);
      const allowed = () => {
        const live = access();
        return !!live && allowsIntegration(binding, { ...live, available: [binding] });
      };
      if (!allowed()) return [];
      return [{
        name, description, shape: { ...shape }, readOnly: operation !== "write", openWorld: true,
        run: async (input, call) => {
          try {
            const args = schema.parse(input);
            const invoke = async () => {
              const live = this.#accounts.get(key);
              if (!live || live.lifetime.signal !== signal) throw new Error("Disconnected");
              const cancellation = call?.signal ? AbortSignal.any([signal, call.signal]) : signal;
              return callManagedMcp(live.endpoint, live.token, binding, args, allowed, cancellation);
            };
            return await invokeIntegration(binding, () => {
              const policy = access();
              return policy && { ...policy, available: [{ ...binding, invoke }] };
            });
          } catch {
            // No transport errors, endpoint details or credential material in the transcript.
            const text = operation === "write"
              ? "Managed write unavailable or unconfirmed. Check the outcome before retrying."
              : "Managed integration unavailable or call denied.";
            return { isError: true, content: [{ type: "text", text }] };
          }
        },
      } satisfies AgentTool];
    });
  }
}
