import { z } from "zod";
import type { AssistantIntegrationAccess, IntegrationChoice } from "@shared/assistantIntegrations";
import type { PromptTemplate } from "@shared/templates";
import { NO_PROJECT, PERMISSION_MODES, type Thread } from "@shared/types";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { assertProviderAccess, type IntegrationPolicy } from "./integrationAccess";
import { eligiblePrimary, ManagedAccounts, type AccountKey } from "./managedAccounts";

const knownMode = (mode: unknown) => PERMISSION_MODES.some(m => m.value === mode);
const identifiers = z.array(z.uuid());
const saved = z.strictObject({ revision: z.int().positive(), grants: identifiers });
const key = (home: string, primary: string) => "integrationGrants:" + JSON.stringify([home, primary]);
const unavailable = "Assistant integration access is unavailable. Reload settings.";
type Role = Pick<PromptTemplate, "id" | "updatedAt">;
export type ApproveIntegration = (home: string, primary: string, choice: IntegrationChoice) => Promise<boolean>;

export class AssistantIntegrations {
  readonly accounts: ManagedAccounts;
  // A mode round trip must not revive a pending approval or cached worker.
  // Only active preparations need an entry. The next capture gets a new object.
  private permissions = new Map<string, object>();

  invalidatePermissions(primary: string) {
    this.permissions.delete(primary);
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
