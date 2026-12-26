import { expect, it } from "vitest";
import type { Project } from "@shared/types";
import { offeredIn } from "./Templates";

it("offers a template in every project or one of them, but not in an assistant's home", () => {
  const projects = [{ id: "p", name: "demo" }, { id: "a", name: "Assistant", assistant: true }] as Project[];
  expect(offeredIn(projects, (p) => p.name).map((o) => o.label)).toEqual(["All projects", "demo"]);
});
