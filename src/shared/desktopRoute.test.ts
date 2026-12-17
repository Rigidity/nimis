import { expect, it } from "vitest";
import { desktopRoute } from "./desktopRoute";
import type { DesktopState } from "./desktop";
it("selects unique, shared, explicit, related and already owned work", () => {
  const sdk = { name: "SDK", githubRepo: "org/sdk", id: "sdk", work: [] };
  const app = { name: "app", githubRepo: null, id: "app", work: [{ id: "worker", title: "App integration", refs: ["org/app#3"] }] };
  const pair = { id: "here", device: "there", projects: [sdk, app] } as DesktopState;
  const route = (project: string, opts = {}) => desktopRoute(pair, [sdk], { project, ...opts });
  const alias = {
    ...pair,
    projects: [{ ...sdk, name: "other-sdk", id: "remote", work: [{ id: "owner", title: "existing", refs: ["org/sdk#7"] }] }],
  };
  expect(desktopRoute(alias, [sdk], { project: "SDK", ref: "org/sdk#7" })).toMatchObject({ worker: "owner", device: "there" });
  expect(desktopRoute(alias, [sdk], { project: "SDK", ref: "org/sdk#7", target: "here" }).device).toBeUndefined();
  expect(route("app").device).toBe("there");
  expect(route("org/sdk").device).toBe("here");
  expect(route("SDK", { relatedThread: "worker" }).device).toBe("there");
  expect(route("SDK", { target: "here", relatedThread: "worker" }).device).toBe("here");
  expect(route("app", { ref: "org/app#3" })).toMatchObject({ worker: "worker" });
  expect(route("app", { ref: "org/app#3", target: "here" }).device).toBeUndefined();
});

it("prefers existing owners, explicit choices and related work over the last checkout, even across peers", () => {
  const project = { name: "a", id: "a", githubRepo: "ORG/A", work: [] };
  const peers = ["one", "two"].map(device => ({
    device, online: true, projects: [{ ...project, id: device, work: [{ id: device, title: "related", refs: [device + "#1"] }] }],
  })) as DesktopState[];
  const group = { id: "local", peers, lastUsed: { "org/a": "two" } } as unknown as DesktopState;
  const route = (options = {}) => desktopRoute(group, [project], { project: project.name, ...options });
  expect(route().device).toBe("two");
  const work = [{ id: "local-related", title: "Here", refs: [] }];
  expect(desktopRoute(group, [{ ...project, work }], { project: "a", relatedThread: "local-related" }).device).toBe("local");
  expect(route({ relatedThread: "one" }).device).toBe("one");
  expect(route({ target: "local", relatedThread: "one" }).device).toBe("local");
  expect(route({ ref: "one#1" })).toMatchObject({ worker: "one", device: "one" });
  expect(route({ ref: "one#1", target: "two" }).device).toBeUndefined();
  peers[1].online = false;
  expect(route().device).toBe("local");
  expect(route({ target: "two" }).device).toBe("two");
  expect(route({ ref: "two#1" })).toMatchObject({ worker: "two", device: "two" });
  delete group.lastUsed;
  expect(route().device).toBe("local");
});
