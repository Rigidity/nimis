import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { browserPartition } from "./browser";

async function setup(permissionMode: "default" | "bypassPermissions" = "bypassPermissions") {
  const browser = new FakeBrowserHost(() => {}, { fetch: async () => ({ ok: true, status: 200, text: async () => "<title>Demo</title>" }) });
  const t = await makeProject({ backend: { browser } });
  const primary = await t.backend.createAssistant({ permissionMode });
  const { id, projectId: home } = primary;
  const select = (revision: number, profile: "home" | "alternate" | "off") => t.backend.setAssistantBrowserProfile(home, id, revision, profile);
  const turn = async () => {
    const count = t.runners.length;
    t.backend.sendUserMessage(id, "hello");
    await waitFor(() => t.runners.length > count && t.statusOf(id) === "idle", "new assistant session");
    return t.runners.at(-1)!["hooks"].browser;
  };
  return { ...t, browser, primary, home, id, select, turn };
}

const go = { kind: "url", url: "https://demo.invalid/" } as const;

it("shares the selected partition between the user and both tool paths and revokes cached calls", async () => {
  const t = await setup();
  const { backend, home, id, browser, select, turn } = t;
  expect(backend.getAssistantBrowserProfile(home, id)).toEqual({ profile: "home", revision: 0 });
  const original = await turn();
  const snapshot = original!.tools.find(tool => tool.name === "snapshot")!;
  expect((await snapshot.run({})).isError).toBeFalsy();
  expect(browser.partitions.get(id)).toBe(browserPartition(home));
  await select(0, "alternate");
  expect(browser.state(id)).toBeNull();
  expect(await snapshot.run({})).toMatchObject({ isError: true });
  await backend.navigateBrowser(id, go);
  expect(browser.partitions.get(id)).toBe(`persist:nimis-alt-${home}`);
  const alternate = await turn();
  const inspect = alternate!.tools.find(tool => tool.name === "get_browser_state")!;
  expect((await inspect.run({})).isError).toBeFalsy();
  await select(1, "off");
  expect(await inspect.run({})).toMatchObject({ isError: true });
  expect(await turn()).toBeUndefined();
  expect(browser.state(id)).toBeNull();
  expect(backend.getBrowser(id)).toBeNull();
  await expect(backend.navigateBrowser(id, go)).rejects.toThrow(/off/);
  expect(() => backend.setBrowserViewport(id, 400)).toThrow(/off/);
  await select(2, "home");
  expect(await snapshot.run({})).toMatchObject({ isError: true });
  expect(await turn()).toBeDefined();
  backend.shutdown();
});

it("keeps the same choice separate across homes and restarts and rejects stale updates", async () => {
  const { backend, store, home, id, dir, project, primary, select, browser } = await setup();
  const other = store.insertProject({ id: "other", name: "Second", path: join(dir, "other"), assistant: true, setupScript: "", createdAt: 1 });
  const second = store.insertThread({ ...primary, id: "second", projectId: other.id, cwd: other.path });
  await select(0, "alternate");
  await expect(select(0, "off")).rejects.toThrow(/changed/);
  await expect(select(1, "stale" as never)).rejects.toThrow(/Unknown/);
  for (const wrong of [project.id, "absent", "", other.id]) {
    expect(() => backend.getAssistantBrowserProfile(wrong, id)).toThrow(/unavailable/);
    await expect(backend.setAssistantBrowserProfile(wrong, id, 0, "off")).rejects.toThrow(/unavailable/);
  }
  expect(backend.getAssistantBrowserProfile(other.id, second.id).profile).toBe("home");
  await backend.setAssistantBrowserProfile(other.id, second.id, 0, "alternate");
  await backend.navigateBrowser(id, go);
  await backend.navigateBrowser(second.id, go);
  expect(browser.partitions.get(second.id)).not.toBe(browser.partitions.get(id));
  await select(1, "off");
  expect(browser.state(second.id)).not.toBeNull();
  backend.shutdown();
  const u = await makeBackend(dir);
  expect(u.backend.getAssistantBrowserProfile(home, id)).toEqual({ revision: 2, profile: "off" });
  expect(u.backend.getAssistantBrowserProfile(other.id, second.id)).toEqual({ revision: 1, profile: "alternate" });
  u.store.deleteThread(second.id);
  await expect(u.backend.setAssistantBrowserProfile(other.id, second.id, 1, "home")).rejects.toThrow(/unavailable/);
  u.backend.shutdown();
});

it("checks again before navigation if access changes during open", async () => {
  const { backend, browser, select, id } = await setup();
  const navigate = vi.spyOn(browser, "navigate");
  const pending = backend.navigateBrowser(id, go);
  await select(0, "off");
  await expect(pending).rejects.toThrow(/changed/);
  expect(navigate).not.toHaveBeenCalled();
  backend.shutdown();
});

it.each([null, { revision: 1, profile: "missing" }])("never substitutes the home profile for malformed settings %j", async invalid => {
  const { store, backend, home, id, turn, browser } = await setup();
  store.setSetting(`assistantBrowser:${home}`, invalid);
  expect(() => backend.getAssistantBrowserProfile(home, id)).toThrow(/unavailable/);
  await expect(backend.navigateBrowser(id, go)).rejects.toThrow(/unavailable/);
  expect(await turn()).toBeUndefined();
  expect(browser.state(id)).toBeNull();
  backend.shutdown();
});

it("does not revive a previous handler when switching back before the next message", async () => {
  const { select, turn, browser, id, backend } = await setup();
  const first = await turn();
  await select(0, "off");
  await select(1, "home");
  const snapshot = first!.tools.find(tool => tool.name === "snapshot")!;
  expect(await snapshot.run({})).toMatchObject({ isError: true });
  expect(browser.state(id)).toBeNull();
  backend.shutdown();
});

it("cannot approve a pending navigation into either profile after a switch", async () => {
  const { backend, browser, select, id, statusOf } = await setup("default");
  const open = vi.spyOn(browser, "open");
  const navigate = vi.spyOn(browser, "navigate");
  const approveTurn = () => waitFor(() => {
    const [request] = backend.pendingApprovals();
    if (request) backend.resolveApproval(request.id, true);
    return statusOf(id) === "idle";
  }, "browser turn");
  backend.sendUserMessage(id, "browse");
  await waitFor(() => backend.pendingApprovals().length === 1, "pending navigation");
  expect(backend.pendingApprovals()[0].toolName).toMatch(/navigate$/);
  await select(0, "alternate");
  await approveTurn();
  expect(open).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(browser.state(id)).toBeNull();
  backend.sendUserMessage(id, "browse");
  await approveTurn();
  expect(navigate).toHaveBeenCalledOnce();
  expect(browser.state(id)?.title).toBe("Demo");
  backend.shutdown();
});

it("revokes immediately while background work delays the new catalog", async () => {
  const { backend, browser, select, id, turn, runners, results } = await setup();
  const original = await turn();
  const task = (message: Record<string, unknown>) => feedSdk(backend, id, {
    uuid: crypto.randomUUID(), session_id: "s", type: "system", task_id: "watch", ...message,
  });
  task({ subtype: "task_started", description: "watch", task_type: "local_bash", ambient: true });
  await select(0, "alternate");
  backend.sendUserMessage(id, "hello");
  await waitFor(() => results(id).length === 2, "second turn");
  expect(runners).toHaveLength(1);
  const snapshot = original!.tools.find(tool => tool.name === "snapshot")!;
  expect(await snapshot.run({})).toMatchObject({ isError: true });
  expect(browser.state(id)).toBeNull();
  task({ subtype: "task_notification", status: "completed", output_file: "", summary: "done" });
  const updated = await turn();
  expect((await updated!.tools.find(tool => tool.name === "snapshot")!.run({})).isError).toBeFalsy();
  expect(browser.partitions.get(id)).toMatch(/^persist:nimis-alt-/);
  backend.shutdown();
});

it("keeps the profile for a replacement primary and rejects the previous primary", async () => {
  const { backend, home, id, browser, select } = await setup();
  await select(0, "alternate");
  await backend.navigateBrowser(id, go);
  const partition = browser.partitions.get(id);
  const saved = { profile: "alternate", revision: 1 };
  expect(await select(1, "alternate")).toEqual(saved);
  expect(browser.state(id)).not.toBeNull();
  await backend.manageAssistant(id, "delete");
  const replacement = await backend.createAssistant({});
  expect(replacement.id).not.toBe(id);
  expect(() => backend.getAssistantBrowserProfile(home, id)).toThrow(/unavailable/);
  await expect(select(1, "off")).rejects.toThrow(/unavailable/);
  expect(backend.getAssistantBrowserProfile(home, replacement.id)).toEqual(saved);
  await backend.navigateBrowser(replacement.id, go);
  expect(browser.partitions.get(replacement.id)).toBe(partition);
  backend.shutdown();
});

it("denies an ordinary thread bound to an assistant home", async () => {
  const { backend, store, primary, browser, runners, statusOf } = await setup();
  const { id } = store.insertThread({ ...primary, id: "misbound", assistant: false, assistantId: undefined });
  await expect(backend.navigateBrowser(id, go)).rejects.toThrow(/unavailable/);
  backend.sendUserMessage(id, "hello");
  await waitFor(() => runners.length === 1 && statusOf(id) === "idle", "ordinary session");
  expect(runners[0]["hooks"].browser).toBeUndefined();
  expect(browser.state(id)).toBeNull();
  backend.shutdown();
});
