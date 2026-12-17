import { expect, it, vi } from "vitest";
import { makeProject } from "../test/helpers";

it("rejects stale primary, ordinary project and disabled linking without network requests", async () => {
  const t = await makeProject();
  const { id, projectId: home } = await t.backend.createAssistant({});
  const service = t.backend.integrations;
  const approve = vi.fn(async () => true);
  expect(() => service.settingsAccess(t.project.id, id)).toThrow();
  expect(() => service.settingsAccess(home, "missing")).toThrow();
  await t.backend.manageAssistant(id, "disable");
  await expect(service.connectCalendar(home, id, 0, crypto.randomUUID(), {
    server: "test.invalid", accountId: "example", token: "fixture-private",
  }, approve)).rejects.toThrow();
  expect(approve).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("keeps cached access out of private, unknown, paired and retired sessions", async () => {
  const t = await makeProject();
  const thread = await t.backend.createAssistant({});
  const service = t.backend.integrations;
  let live = true;
  const cached = service.server(thread.id, () => live)!.tools[0];
  const read = t.store.getThread.bind(t.store);
  for (const privacy of ["private", "incognito", "unsupported"]) {
    const spy = vi.spyOn(t.store, "getThread").mockImplementation(id =>
      id === thread.id ? { ...thread, privacy } as typeof thread : read(id));
    expect(service.server(thread.id, () => true)).toBeUndefined();
    expect((await cached.run({})).isError).toBe(true);
    spy.mockRestore();
  }
  const inbound = vi.spyOn(t.backend.desktops, "inbound").mockReturnValue({} as never);
  expect(service.server(thread.id, () => true)).toBeUndefined();
  expect((await cached.run({})).isError).toBe(true);
  inbound.mockRestore();
  live = false;
  expect((await cached.run({})).isError).toBe(true);
  await t.backend.shutdown();
});
