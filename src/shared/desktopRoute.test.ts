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
