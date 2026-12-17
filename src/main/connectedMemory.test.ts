import { expect, it, vi } from "vitest";
import { makeBackend, tempDir } from "../test/helpers";
import { ConnectedMemory, type DocumentSource } from "./connectedMemory";

async function setup(dir = tempDir(), service = "documents", tool = "read_document", operation: "read" | "write" | "availability" = "read") {
  const { backend, store } = await makeBackend(dir);
  const primary = store.getAssistantThread() ?? await backend.createAssistant({});
  const integrations = backend.integrations;
  const { id: primaryId, projectId: assistantId } = primary;
  const account = { primaryId, assistantId, service, serverId: "server", accountId: "one" };
  const get = () => integrations.getAssistantIntegrationAccess(assistantId, primaryId);
  const grant = (ids: string[]) => integrations.setAssistantIntegrationGrants(assistantId, primaryId, get().revision, ids, async () => true);
  async function connect() {
    integrations.accounts.register(account, "https://fixture.invalid/mcp", "fixture-token", [
      { name: tool, operation, description: "Synthetic test read", shape: {} },
    ]);
    const choiceId = get().available[0].id;
    const { revision } = await grant([choiceId]);
    return { assistantId, primaryId, accountId: account.accountId, serverId: account.serverId,
      choiceId, revision, documentId: "doc", expiresAt: null } satisfies DocumentSource;
  }
  const source = await connect();
  const permission = new AbortController();
  const document = { documentId: "doc", modifiedAt: 1000, text: "synthetic garden checklist" };
  const release = vi.fn();
  const adapter = {
    ...account, choiceId: source.choiceId,
    authorize: vi.fn(async (): Promise<{ signal: AbortSignal; release(): void } | undefined> => ({ signal: permission.signal, release })),
    read: vi.fn(async () => document),
  };
  const caller = { thread: primary, access: "unrestricted" as "unrestricted" | "restricted", role: null as string | null };
  const approve = vi.fn(async () => true);
  const host = { caller: () => caller, approve, adapter: () => adapter };
  const memory = new ConnectedMemory(store, integrations, host);
  const deliver = vi.fn();
  return { backend, store, integrations, account, primary, grant, connect, source, permission, release, document, adapter, caller, approve, host, memory, deliver };
}

it("requires a new document approval after forgetting, restart and a new account generation", async () => {
  const dir = tempDir();
  const t = await setup(dir);
  const { source, memory, deliver, adapter, document } = t;
  expect(await new ConnectedMemory(t.store, t.integrations).optIn(source)).toBe(false);
  expect(await memory.recall(source, deliver)).toBe(false);
  t.approve.mockResolvedValueOnce(false);
  expect(await memory.optIn(source)).toBe(false);
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(adapter.authorize).not.toHaveBeenCalled();
  expect(await memory.optIn(source)).toBe(true);
  expect(t.approve).toHaveBeenCalledWith(source);
  expect(await memory.recall(source, deliver)).toBe(true);
  const fingerprint = deliver.mock.calls[0][1];
  expect(deliver).toHaveBeenCalledWith(document, expect.any(String));
  expect(await memory.inspect(source, fingerprint, deliver)).toBe(true);
  adapter.read.mockResolvedValueOnce({ ...document, text: "changed" });
  expect(await memory.inspect(source, fingerprint, deliver)).toBe(false);
  expect(adapter.authorize).toHaveBeenCalledTimes(3);
  expect(adapter.read).toHaveBeenCalledTimes(3);
  memory.forget(source);
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(await memory.inspect(source, fingerprint, deliver)).toBe(false);
  expect(await memory.optIn(source)).toBe(true);
  expect(await memory.inspect(source, fingerprint, deliver)).toBe(false);
  t.integrations.accounts.revoke(t.account);
  const next = await t.connect();
  expect(next.choiceId).not.toBe(source.choiceId);
  expect(next.revision).toBeGreaterThan(source.revision);
  adapter.choiceId = next.choiceId;
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(await memory.recall(next, deliver)).toBe(false);
  expect(await memory.optIn(next)).toBe(true);
  expect(await memory.recall(next, deliver)).toBe(true);
  expect(JSON.stringify(t.backend.getAssistantMemory(source.assistantId))).not.toContain(document.text);
  expect(JSON.stringify(t.backend.getEvents(source.primaryId))).not.toContain(document.text);
  await t.backend.shutdown();
  const u = await setup(dir);
  expect(u.source.assistantId).toBe(source.assistantId);
  expect(u.source.choiceId).not.toBe(next.choiceId);
  expect(await u.memory.recall(next, deliver)).toBe(false);
  expect(await u.memory.recall(u.source, deliver)).toBe(false);
  expect(u.adapter.authorize).not.toHaveBeenCalled();
  expect(await u.memory.optIn(u.source)).toBe(true);
  expect(await u.memory.recall(u.source, deliver)).toBe(true);
  await u.backend.shutdown();
});

it.each([
  ["custom", "read_document", "write"], ["custom", "read_document", "read"],
  ["calendar", "read_document", "read"], ["documents", "generic", "read"],
  ["documents", "read_document", "availability"], ["documents", "read_document", "write"],
] as const)("rejects incompatible managed choices %s/%s/%s", async (service, tool, operation) => {
  const t = await setup(tempDir(), service, tool, operation);
  expect(await t.memory.optIn(t.source)).toBe(false);
  expect(t.approve).not.toHaveBeenCalled();
  expect(t.adapter.read).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("keeps callers, homes and accounts separate and blocks restricted, private or untrusted callers", async () => {
  const t = await setup();
  const other = await t.backend.createAssistant({ profile: { name: "Other", instructions: "" } });
  const { source, memory, deliver, caller, primary, adapter } = t;
  for (const patch of [{ accountId: "two" }, { serverId: "other" }, { revision: 0 }, { primaryId: other.id },
    { assistantId: other.projectId }, { assistantId: "" }, { choiceId: crypto.randomUUID() }]) {
    expect(await memory.optIn({ ...source, ...patch })).toBe(false);
  }
  expect(await memory.optIn(source)).toBe(true);
  for (const thread of [other, { ...primary, assistant: false }, { ...primary, nimisLookupOnly: true },
    { ...primary, privacy: "private" as const }, { ...primary, privacy: "incognito" as const }]) {
    caller.thread = thread;
    expect(await memory.recall(source, deliver)).toBe(false);
  }
  caller.thread = primary;
  caller.access = "restricted";
  expect(await memory.recall(source, deliver)).toBe(false);
  caller.access = "unrestricted";
  caller.role = "worker";
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(adapter.authorize).not.toHaveBeenCalled();
  caller.role = null;
  adapter.authorize.mockResolvedValueOnce(undefined);
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(adapter.read).not.toHaveBeenCalled();
  adapter.read.mockResolvedValueOnce({ ...t.document, documentId: "other" });
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it.each(["forget", "revoke", "disconnect", "adapter", "mode", "reconnect", "disable", "settle", "handoff", "document", "restricted", "expiry"])(
  "drops an in-flight document on %s", async action => {
    const t = await setup();
    const { source, memory, adapter, primary, deliver } = t;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const expiring = { ...source, expiresAt: now + 5000 };
    try {
      expect(await memory.optIn(expiring)).toBe(true);
      adapter.read.mockImplementationOnce(async () => {
        switch (action) {
          case "forget": memory.forget(source); break;
          case "revoke": await t.grant([]); break;
          case "disconnect": t.integrations.accounts.revoke(t.account); break;
          case "adapter": t.host.adapter = () => ({ ...adapter }); break;
          case "mode":
            await t.backend.setPermissionMode(primary.id, primary.permissionMode === "plan" ? "default" : "plan");
            await t.backend.setPermissionMode(primary.id, primary.permissionMode);
            break;
          case "reconnect": t.integrations.accounts.revoke(t.account); await t.connect(); break;
          case "disable": await t.backend.manageAssistant(primary.id, "disable"); break;
          case "settle": t.store.updateThread(primary.id, { settledAt: now }); break;
          case "handoff": t.store.appendEvent(primary.id, { kind: "new-session", provider: primary.provider, model: primary.model }); break;
          case "document": t.permission.abort(); break;
          case "restricted": t.caller.access = "restricted"; break;
          case "expiry":
            // Hit the deadline during the last synchronous access check.
            t.host.adapter = () => {
              clock.mockReturnValue(now + 5000);
              return adapter;
            };
            break;
        }
        return t.document;
      });
      expect(await memory.recall(expiring, deliver)).toBe(false);
      expect(t.release).toHaveBeenCalledOnce();
      expect(adapter.read).toHaveBeenCalledOnce();
      expect(deliver).not.toHaveBeenCalled();
      if (action === "disconnect") {
        const access = t.integrations.getAssistantIntegrationAccess(source.assistantId, source.primaryId);
        expect(access.revision).toBe(source.revision);
        expect(access.available).toEqual([]);
      }
      if (action === "mode") expect(t.store.getThread(primary.id)?.permissionMode).toBe(primary.permissionMode);
      if (action === "disable" || action === "settle") expect(memory.forget(source)).toBe(false);
      if (action === "revoke") expect(memory.forget(source)).toBe(true);
      if (action === "forget" || action === "expiry") {
        clock.mockReturnValue(now);
        t.host.adapter = () => adapter;
        t.store.appendEvent(primary.id, { kind: "new-session", provider: primary.provider, model: primary.model });
        expect(await memory.recall(expiring, deliver)).toBe(false);
        expect(adapter.read).toHaveBeenCalledOnce();
      }
    } finally {
      clock.mockRestore();
      await t.backend.shutdown();
    }
  },
);

it.each(["success", "aborted", "read failure", "receipt mismatch", "delivery failure"])(
  "releases one document monitor after %s", async outcome => {
    const t = await setup();
    const { memory, source, adapter, permission, release, deliver } = t;
    try {
      expect(await memory.optIn(source)).toBe(true);
      if (outcome === "aborted") permission.abort();
      if (outcome === "success" || outcome === "delivery failure") {
        release.mockImplementationOnce(() => { throw new Error("cleanup failed"); });
      }
      if (outcome === "read failure") adapter.read.mockRejectedValueOnce(new Error("read failed"));
      deliver.mockImplementationOnce(() => {
        expect(release).not.toHaveBeenCalled();
        if (outcome === "delivery failure") throw new Error("delivery failed");
      });

      const result = outcome === "receipt mismatch"
        ? memory.inspect(source, "stale", deliver)
        : memory.recall(source, deliver);
      if (outcome === "delivery failure") await expect(result).rejects.toThrow("delivery failed");
      else expect(await result).toBe(outcome === "success");
      expect(deliver).toHaveBeenCalledTimes(outcome === "success" || outcome === "delivery failure" ? 1 : 0);
      expect(adapter.read).toHaveBeenCalledTimes(outcome === "aborted" ? 0 : 1);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await t.backend.shutdown();
    }
  },
);

it("blocks stale opt-in and revoked permission before the document read", async () => {
  const t = await setup();
  t.approve.mockImplementationOnce(async () => { t.memory.forget(t.source); return true; });
  expect(await t.memory.optIn(t.source)).toBe(false);
  expect(await t.memory.optIn(t.source)).toBe(true);
  t.adapter.authorize.mockImplementationOnce(async () => { await t.grant([]); return { signal: t.permission.signal, release: t.release }; });
  expect(await t.memory.recall(t.source, t.deliver)).toBe(false);
  expect(t.release).toHaveBeenCalledOnce();
  expect(t.adapter.read).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("isolates matching account and document identifiers across homes, including forgetting", async () => {
  const t = await setup();
  const other = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const assistantId = other.projectId;
  const primaryId = other.id;
  const account = { ...t.account, assistantId, primaryId };
  t.integrations.accounts.register(account, "https://fixture.invalid/mcp", "fixture-token", [
    { name: "read_document", operation: "read", description: "Synthetic document", shape: {} },
  ]);
  const choiceId = t.integrations.getAssistantIntegrationAccess(assistantId, primaryId).available[0].id;
  const { revision } = await t.integrations.setAssistantIntegrationGrants(assistantId, primaryId, 0, [choiceId], async () => true);
  const source = { ...t.source, assistantId, primaryId, choiceId, revision };
  const secondAdapter = { ...t.adapter, ...account, choiceId, read: async () => ({ ...t.document, text: "other" }) };
  const host = { ...t.host, adapter: (id: string) => id === choiceId ? secondAdapter : t.adapter };
  const memory = new ConnectedMemory(t.store, t.integrations, host);
  expect(await memory.optIn(t.source)).toBe(true);
  t.caller.thread = other;
  expect(await memory.recall(source, t.deliver)).toBe(false);
  expect(await memory.optIn(source)).toBe(true);
  expect(memory.forget(t.source)).toBe(false);
  expect(await memory.recall(source, t.deliver)).toBe(true);
  expect(t.deliver.mock.calls[0][0].text).toBe("other");
  expect(memory.forget(source)).toBe(true);
  t.caller.thread = t.primary;
  expect(await memory.recall(t.source, t.deliver)).toBe(true);
  expect(t.deliver.mock.calls[1][0].text).toBe(t.document.text);
  await t.backend.shutdown();
});

it("requires separate consent with unchanged grants and rechecks a valid inspection during delivery", async () => {
  const t = await setup();
  const { memory, source, deliver, document, adapter, permission } = t;
  expect(await memory.optIn(source)).toBe(true);
  const fresh = new ConnectedMemory(t.store, t.integrations, t.host);
  expect(await fresh.recall(source, deliver)).toBe(false);
  t.approve.mockResolvedValueOnce(false);
  expect(await memory.optIn({ ...source, expiresAt: Date.now() + 60000 })).toBe(false);
  expect(await memory.recall(source, deliver)).toBe(true);
  const fingerprint = deliver.mock.calls[0][1];
  adapter.read.mockImplementationOnce(async () => {
    permission.abort();
    return document;
  });
  expect(await memory.inspect(source, fingerprint, deliver)).toBe(false);
  expect(adapter.read).toHaveBeenCalledTimes(2);
  expect(deliver).toHaveBeenCalledOnce();
  await t.backend.shutdown();
});

it("keeps one renewal pending until approval or forget without interrupting existing consent", async () => {
  const t = await setup();
  const { memory, source, approve, deliver } = t;
  expect(await memory.optIn(source)).toBe(true);
  let finish!: (approved: boolean) => void;
  approve.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const renewal = memory.optIn({ ...source, expiresAt: Date.now() + 60000 });
  expect(await memory.optIn({ ...source, revision: source.revision + 1 })).toBe(false);
  expect(await memory.optIn(source)).toBe(false);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(await memory.recall(source, deliver)).toBe(true);
  expect(memory.forget(source)).toBe(true);
  finish(true);
  expect(await renewal).toBe(false);
  expect(await memory.recall(source, deliver)).toBe(false);
  expect(deliver).toHaveBeenCalledOnce();
  await t.backend.shutdown();
});

it.each(["recall", "inspect"] as const)("rejects a same-choice regrant during %s until fresh consent", async path => {
  const t = await setup();
  const { source, memory, adapter, deliver } = t;
  try {
    expect(await memory.optIn(source)).toBe(true);
    expect(await memory.recall(source, deliver)).toBe(true);
    const fingerprint = deliver.mock.calls[0][1];
    deliver.mockClear();
    adapter.read.mockImplementationOnce(async () => {
      await t.grant([source.choiceId]);
      return t.document;
    });

    const delivered = path === "recall"
      ? await memory.recall(source, deliver)
      : await memory.inspect(source, fingerprint, deliver);
    const access = t.integrations.getAssistantIntegrationAccess(source.assistantId, source.primaryId);
    expect(access.grants).toEqual([source.choiceId]);
    expect(access.revision).toBe(source.revision + 1);
    expect(delivered).toBe(false);

    const updated = { ...source, revision: access.revision };
    expect(await memory.recall(source, deliver)).toBe(false);
    expect(await memory.recall(updated, deliver)).toBe(false);
    expect(adapter.read).toHaveBeenCalledTimes(2);
    expect(t.approve).toHaveBeenCalledOnce();
    expect(await memory.optIn(updated)).toBe(true);
    expect(t.approve).toHaveBeenNthCalledWith(2, updated);
    expect(await memory.inspect(updated, fingerprint, deliver)).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(await memory.recall(updated, deliver)).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
  } finally {
    await t.backend.shutdown();
  }
});
