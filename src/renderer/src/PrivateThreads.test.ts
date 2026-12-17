import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PrivateDialog } from "./PrivateThreads";

// Exercise dialog actions in Node with a synthetic bridge, as in QuickCapture.test.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!(i in hooks.values)) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => { hooks.values[i] = value; }];
  },
  useRef: () => ({ current: null }),
  useEffect(effect: () => void, deps: unknown[]) {
    if (!deps.length && !(hooks.index in hooks.values)) hooks.values[hooks.index] = effect();
  },
}));
vi.mock("./conversation", () => ({}));
afterEach(() => { hooks.values.length = 0; vi.unstubAllGlobals(); });

function render(entry: "list" | "assistant" = "list") {
  hooks.index = 0;
  const tree = PrivateDialog({ entry, close: vi.fn(), refreshUsage: vi.fn() });
  type Control = { children: ReactNode; id?: string; value: string; disabled: boolean; onChange(event: unknown): void; onClick(): Promise<void> };
  const controls = new Map<string, Control>();
  function labelOf(node: ReactNode): string {
    return Children.toArray(node).map(c => typeof c === "string" ? c : isValidElement<Control>(c) ? labelOf(c.props.children) : "").join("");
  }
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<Control>(child)) return;
      const label = child.props.id ?? labelOf(child.props.children);
      if (label && (child.props.id || "onClick" in child.props)) controls.set(label, child.props);
      visit(child.props.children);
    });
  }
  visit(tree);
  return (label: string) => controls.get(label)!;
}

it("keeps a lost first send blocked after reload until the user accepts another possible charge", async () => {
  const list = { model: "claude", threads: [], assistants: [], current: null };
  const request = vi.fn().mockResolvedValueOnce(list).mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce(list);
  vi.stubGlobal("window", { nimis: { privateThreads: request } });
  render();
  await Promise.resolve();
  render()("private-text").onChange({ target: { value: "draft" } });
  await render()("Start private thread").onClick();
  expect(render()("Start private thread").disabled).toBe(true);
  await render()("Reload history and keep draft").onClick();
  expect(render()("private-text").value).toBe("draft");
  expect(render()("Start private thread").disabled).toBe(true);
  await render()("Allow a new send that may cost extra").onClick();
  expect(render()("Start private thread").disabled).toBe(false);
  expect(request).toHaveBeenCalledTimes(3);
});

it("lets the user clear a retained name when Claude becomes unavailable", async () => {
  const list = { model: "claude", threads: [{ id: "one", title: "Saved" }], assistants: [], current: null };
  const request = vi.fn().mockResolvedValueOnce(list).mockRejectedValueOnce(Error("Model unavailable."))
    .mockResolvedValueOnce({ ...list, model: null });
  vi.stubGlobal("window", { nimis: { privateThreads: request } });
  render("assistant");
  await Promise.resolve();
  expect(render()("Saved")).toBeUndefined();
  render()("private-assistant-name").onChange({ target: { value: "New" } });
  await render()("Create private assistant").onClick();
  await render()("Reload history and keep draft").onClick();
  expect(render()("Create private assistant").disabled).toBe(true);
  expect(render()("private-assistant-name").value).toBe("New");
  expect(render()("Saved").disabled).toBe(true);
  render()("private-assistant-name").onChange({ target: { value: "" } });
  expect(render()("Saved").disabled).toBe(false);
});
