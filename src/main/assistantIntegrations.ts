import { z } from "zod";
import type { CalendarConnection, LinkedAccount } from "@shared/assistantIntegrations";
import { isOrdinary } from "@shared/privacy";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { linkedRequest } from "./managedMcp";
import { eligiblePrimary, ManagedAccounts } from "./managedAccounts";

const unavailable = "Account unavailable. Reload settings.";
const connection = z.strictObject({
  server: z.string().max(100).regex(/^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/),
  accountId: z.string().max(100).regex(/^[a-zA-Z0-9_@.-]+$/),
  tokenScoped: z.boolean().optional(),
  token: z.string().max(8192).regex(/^[A-Za-z0-9._~+/-]+=*$/),
});
export type ApproveCalendar = (home: string, primary: string, endpoint: string, account: string, service: string) => Promise<boolean>;

export class AssistantIntegrations {
  readonly accounts: ManagedAccounts;
  private connections = new Map<string, { attempt: string; controller: AbortController }>();
  private memoryVersions = new Map<string, object>();

  constructor(private store: Store, private backend: Pick<Backend, "desktops">, private changing: (id: string) => boolean) {
    this.accounts = new ManagedAccounts((home, primary) => this.current(home, primary));
  }

  private current(home: string, primary: string) {
    if (!home || !primary || this.store.getAssistantHome(home)?.id !== home) return false;
    const thread = this.store.getAssistantThread(home);
    return eligiblePrimary(thread, home) && thread.id === primary && !this.backend.desktops.inbound(primary);
  }

  settingsAccess(home: string, primary: string) {
    if (!this.current(home, primary)) throw new Error(unavailable);
    return this.accounts.settings(home, primary);
  }

  server(id: string, active: () => boolean) {
    const local = () => {
      const thread = this.store.getThread(id);
      return thread && isOrdinary(thread) && !this.backend.desktops.inbound(id) ? thread : undefined;
    };
    if (!local()) return;
    return this.accounts.server((includeOrigin) => {
      let thread = local();
      if (!thread || !active()) return;
      if (!includeOrigin) return {};
      const seen = new Set<string>();
      while (thread && isOrdinary(thread) && !seen.has(thread.id)) {
        if (thread.assistant) return { home: thread.assistantId };
        seen.add(thread.id);
        thread = thread.parentId ? this.store.getThread(thread.parentId) : undefined;
      }
      return {};
    });
  }

  memoryVersion(home: string, primary: string) {
    if (!this.current(home, primary) || this.changing(primary)) throw new Error(unavailable);
    const value = this.memoryVersions.get(primary) ?? {};
    this.memoryVersions.set(primary, value);
    return value;
  }

  invalidatePermissions(primary: string) {
    this.memoryVersions.delete(primary);
    this.connections.get(primary)?.controller.abort();
  }

  forgetPrimary(primary: string) {
    this.invalidatePermissions(primary);
    this.accounts.forgetPrimary(primary);
  }

  cancelCalendarConnection(primary: string, attempt: string) {
    const pending = this.connections.get(primary);
    if (pending && pending.attempt === attempt) pending.controller.abort();
  }

  async connectCalendar(home: string, primary: string, revision: number, attempt: string, input: CalendarConnection, approve?: ApproveCalendar) {
    const parsed = connection.safeParse(input);
    if (!parsed.success || !approve || !z.uuid().safeParse(attempt).success) throw new Error("Check the server, account and token.");
    const { server, accountId, token, tokenScoped } = parsed.data;
    const url = URL.parse("https://" + server + "/mcp");
    if (!url || url.host !== server.toLowerCase().replace(/:443$/, "") || url.href.includes(token.toLowerCase()) || accountId.toLowerCase().includes(token.toLowerCase())) {
      throw new Error("Use a server hostname and an account ID without credentials.");
    }
    const serverId = url.host;
    const account: Omit<LinkedAccount, "id"> = { service: tokenScoped ? "custom" : "calendar", accountId, serverId };
    const controller = new AbortController();
    const check = () => {
      const access = this.settingsAccess(home, primary);
      const live = this.store.getThread(primary);
      if (controller.signal.aborted || this.changing(primary) || access.revision !== revision || !live || live.assistantDisabled || live.settledAt !== null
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
      await linkedRequest(url.href, token, account.service, accountId, () => !!check(), controller.signal);
      check();
      this.accounts.connect(home, primary, url.href, token, account);
      return this.settingsAccess(home, primary);
    } catch {
      throw new Error("Managed connection failed or was cancelled. Check the account, token and server compatibility.");
    } finally {
      if (this.connections.get(primary)?.controller === controller) this.connections.delete(primary);
    }
  }

  disconnectCalendar(home: string, primary: string, revision: number, choiceId: string) {
    const access = this.settingsAccess(home, primary);
    if (access.revision !== revision || !access.available.some(c => c.id === choiceId)) throw new Error(unavailable);
    this.accounts.disconnect(choiceId);
    return this.settingsAccess(home, primary);
  }
}
