import { z } from "zod";
import type { AssistantIntegrationAccess, CalendarConnection, IntegrationChoice } from "@shared/assistantIntegrations";
import type { PromptTemplate } from "@shared/templates";
import { NO_PROJECT, PERMISSION_MODES, type Thread } from "@shared/types";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { checkManagedServer } from "./managedMcp";
import { assertProviderAccess, type IntegrationPolicy } from "./integrationAccess";
import { eligiblePrimary, ManagedAccounts, type AccountKey } from "./managedAccounts";

const knownMode = (mode: unknown) => PERMISSION_MODES.some(m => m.value === mode);
const identifiers = z.array(z.uuid());
const saved = z.strictObject({ revision: z.int().positive(), grants: identifiers });
const key = (home: string, primary: string) => "integrationGrants:" + JSON.stringify([home, primary]);
const unavailable = "Assistant integration access is unavailable. Reload settings.";
type Role = Pick<PromptTemplate, "id" | "updatedAt">;
const connection = z.strictObject({
  server: z.string().max(100).regex(/^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/),
  accountId: z.string().max(100).regex(/^[a-zA-Z0-9_@.-]+$/),
  customTools: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)).min(1).max(20)
    .refine(names => new Set(names).size === names.length && !names.includes("account_info")).optional(),
  token: z.string().max(8192).regex(/^[A-Za-z0-9._~+/-]+=*$/),
});
export type ApproveCalendar = (home: string, primary: string, endpoint: string, account: string, service: string) => Promise<boolean>;
export type ApproveIntegration = (home: string, primary: string, choice: IntegrationChoice) => Promise<boolean>;

export class AssistantIntegrations {
  readonly accounts: ManagedAccounts;
  private connections = new Map<string, { attempt: string; controller: AbortController }>();
  // A mode round trip must not revive a pending approval or cached worker.
  // Only active preparations need an entry. The next capture gets a new object.
  private permissions = new Map<string, object>();

  invalidatePermissions(primary: string) {
    this.permissions.delete(primary);
    this.connections.get(primary)?.controller.abort();
  }

  forgetPrimary(primary: string) {
    this.invalidatePermissions(primary);
    this.accounts.forgetPrimary(primary);
  }

  private capture(primary: string) {
    const version = this.permissions.get(primary) ?? {};
    this.permissions.set(primary, version);
    return version;
  }

  constructor(private store: Store, private backend: Pick<Backend, "workerRoles" | "desktops">, private changing: (id: string) => boolean) {
    this.accounts = new ManagedAccounts(store);
  }

  getAssistantIntegrationAccess(home: string, primary: string): AssistantIntegrationAccess {
    const project = typeof home === "string" && home && this.store.getAssistantHome(home);
    const thread = project && this.store.getAssistantThread(home);
    if (!project || project.id !== home || !primary || !thread || !eligiblePrimary(thread, home)
        || thread.id !== primary || this.changing(primary) || !knownMode(thread.permissionMode) || this.backend.desktops.inbound(primary)) throw new Error(unavailable);
    const row = this.store.getValue<unknown>(key(home, primary));
    const parsed = saved.safeParse(row);
    if (row !== null && !parsed.success) throw new Error(unavailable);
    const { revision, grants } = parsed.data ?? { revision: 0, grants: [] };
    const available = this.accounts.choices(home, primary);
    const live = grants.filter(id => available.some(choice => choice.id === id));
    return { revision, grants: live, available, unavailable: grants.length - live.length, inheritedTools: "unrestricted" };
  }

  settingsAccess(home: string, primary: string): AssistantIntegrationAccess {
    const access = this.getAssistantIntegrationAccess(home, primary);
    try {
      const preview = this.prepareWorker(() => this.store.getThread(primary), NO_PROJECT).preview();
      if (!preview.blockedReason) access.workerChoices = preview.effective.map(choice => choice.id);
    } catch {
      // Keep revocation available when a disabled or settled primary cannot launch workers.
    }
    return access;
  }

  cancelCalendarConnection(primary: string, attempt: string) {
    const pending = this.connections.get(primary);
    if (pending && pending.attempt === attempt) pending.controller.abort();
  }

  async connectCalendar(home: string, primary: string, revision: number, attempt: string, input: CalendarConnection, approve?: ApproveCalendar) {
    const parsed = connection.safeParse(input);
    if (!parsed.success || !approve || !z.uuid().safeParse(attempt).success) throw new Error("Check the server, account and token.");
    const { server, accountId, token, customTools } = parsed.data;
    const url = URL.parse("https://" + server + "/mcp");
    if (customTools?.some(name => name.toLowerCase().includes(token.toLowerCase())) || !url || url.host !== server.toLowerCase().replace(/:443$/, "") || url.href.includes(token.toLowerCase()) || accountId.toLowerCase().includes(token.toLowerCase())) {
      throw new Error("Use a server hostname and an account ID without credentials.");
    }
    const serverId = url.host;
    const account = { assistantId: home, primaryId: primary, service: customTools ? "custom" : "calendar", accountId, serverId };
    const controller = new AbortController();
    const check = () => {
      const access = this.getAssistantIntegrationAccess(home, primary);
      const live = this.store.getThread(primary);
      if (controller.signal.aborted || access.revision !== revision || !live || live.assistantDisabled || live.settledAt !== null
          || access.available.some(c => c.service === account.service && c.serverId === serverId && c.accountId === accountId)) {
        throw new Error(unavailable);
      }
      return access;
    };
    check();
    const previous = this.connections.get(primary);
    if (previous && !previous.controller.signal.aborted) throw new Error("A connection is already in progress.");
    this.connections.set(primary, { attempt, controller });
    try {
      if (await approve(home, primary, url.href, accountId, account.service) !== true) throw new Error(unavailable);
      check();
      const tools = await checkManagedServer(url.href, token, accountId, customTools, () => !!check(), controller.signal);
      const access = check();
      if (!tools.length) throw new Error(unavailable);
      this.accounts.register(account, url.href, token, tools, true);
      try {
        this.store.setSetting(key(home, primary), { revision: revision + 1, grants: access.grants });
      } catch {
        this.accounts.revoke(account);
        throw new Error(unavailable);
      }
      return this.getAssistantIntegrationAccess(home, primary);
    } catch {
      throw new Error("Managed connection failed or was cancelled. Check the account, token and server compatibility.");
    } finally {
      if (this.connections.get(primary)?.controller === controller) this.connections.delete(primary);
    }
  }

  disconnectCalendar(home: string, primary: string, revision: number, choiceId: string) {
    const access = this.getAssistantIntegrationAccess(home, primary);
    const choice = access.available.find(c => c.id === choiceId && (c.service === "calendar" || c.service === "custom"));
    if (access.revision !== revision || !choice) throw new Error(unavailable);
    this.accounts.revoke({ assistantId: home, ...choice });
    const remaining = this.getAssistantIntegrationAccess(home, primary);
    this.store.setSetting(key(home, primary), { revision: revision + 1, grants: remaining.grants });
    return this.getAssistantIntegrationAccess(home, primary);
  }

  async setAssistantIntegrationGrants(home: string, primary: string, revision: number, requested: string[], approve?: ApproveIntegration) {
    const parsed = identifiers.safeParse(requested);
    if (!parsed.success || !approve) throw new Error(unavailable);
    const grants = parsed.data;
    const check = () => {
      const current = this.getAssistantIntegrationAccess(home, primary);
      const choices = current.available.filter(choice => grants.includes(choice.id));
      if (revision !== current.revision || choices.length !== grants.length) throw new Error(unavailable);
      const additions = choices.filter(choice => !current.grants.includes(choice.id));
      const live = this.store.getThread(primary);
      if (!live || (additions.length && (live.assistantDisabled || live.settledAt !== null))) throw new Error(unavailable);
      return { additions, mode: live.permissionMode };
    };
    const { additions, mode } = check();
    const version = this.capture(primary);
    for (const choice of additions) {
      if (await approve(home, primary, choice) !== true) throw new Error("Integration access was not approved.");
      if (version !== this.permissions.get(primary) || check().mode !== mode) throw new Error(unavailable);
    }
    this.store.setSetting(key(home, primary), { revision: revision + 1, grants });
    return this.getAssistantIntegrationAccess(home, primary);
  }

  /** Backend only. The calling session supplies the authenticated primary, never tool arguments.
   * No worker gets this capability through IPC or by presenting a thread ID. */
  prepareWorker(currentCaller: () => Thread | undefined, projectId: string, workerRole?: Role, inherited: "restricted" | "unrestricted" = "unrestricted") {
    const caller = currentCaller();
    if (!caller) throw new Error(unavailable);
    const { id, assistantId: home } = caller;
    if (!home || !eligiblePrimary(caller, home) || caller.assistantDisabled || caller.settledAt !== null) throw new Error(unavailable);
    const role = workerRole && { id: workerRole.id, updatedAt: workerRole.updatedAt };
    const initial = this.getAssistantIntegrationAccess(home, id);
    const ceiling = new Set(initial.grants);
    const mode = caller.permissionMode;
    const version = this.capture(id);
    const roleLimit = () => {
      if (!role) return "inherit";
      const current = this.backend.workerRoles(id, projectId).find(r => r.id === role.id && r.updatedAt === role.updatedAt);
      if (!current || (current.permissionMode !== null && !knownMode(current.permissionMode))) throw new Error(unavailable);
      if ("nimisLookupOnly" in current && current.nimisLookupOnly !== false) return "lookup";
      return current.permissionMode === "plan" ? "plan" : "inherit";
    };
    const limit = roleLimit();
    // Preview, dispatch, retry and every tool call must use this same captured ceiling.
    const resolve = () => {
      const access = this.getAssistantIntegrationAccess(home, id);
      const authenticated = currentCaller();
      if (!eligiblePrimary(authenticated, home) || authenticated.id !== id || authenticated.permissionMode !== mode
          || authenticated.assistantDisabled || authenticated.settledAt !== null) throw new Error(unavailable);
      const primary = this.store.getThread(id);
      if (version !== this.permissions.get(id) || !primary || primary.permissionMode !== mode || primary.assistantDisabled || primary.settledAt !== null || access.revision !== initial.revision ||
          (projectId !== NO_PROJECT && this.store.getProject(projectId)?.assistant !== false)) throw new Error(unavailable);
      if (roleLimit() !== limit) throw new Error(unavailable);
      const lookupOnly = limit === "lookup";
      const effective = lookupOnly ? [] : access.available.filter(c => ceiling.has(c.id) && access.grants.includes(c.id));
      if (!lookupOnly && effective.length !== ceiling.size) throw new Error(unavailable);
      const plan = mode === "plan" || limit === "plan";
      return { effective: plan ? effective.filter(c => c.operation !== "write") : effective, lookupOnly };
    };
    const dispatch = () => {
      assertProviderAccess(inherited);
      return resolve();
    };
    const policy = (): IntegrationPolicy => {
      const { effective } = dispatch();
      return { assistantId: home, grants: effective, caller: effective, role: effective };
    };
    return {
      preview: () => ({
        ...resolve(), inheritedTools: "unrestricted" as const,
        blockedReason: inherited === "unrestricted" ? undefined : "Provider cannot restrict inherited tools.",
      }),
      dispatch,
      tools: (account: AccountKey) => this.accounts.tools(account, policy),
    };
  }
}
