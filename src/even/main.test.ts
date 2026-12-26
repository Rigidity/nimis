import { afterEach, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ setLocalStorage: vi.fn(), getLocalStorage: vi.fn() }));
vi.mock("@evenrealities/even_hub_sdk", () => ({ waitForEvenAppBridge: async () => host }));
vi.mock("./plugin", () => ({ connect: async () => async () => true }));

afterEach(() => { vi.unstubAllGlobals(); });

it("lets the wearer retry Teach again without clearing the token if storage fails", async () => {
  const origin = "https://computer.example";
  const controls = new Map<string, { disabled: boolean; hidden: boolean; textContent?: string; onclick?: () => Promise<void> }>();
  function control(name: string) {
    if (!controls.has(name)) controls.set(name, { disabled: false, hidden: true });
    return controls.get(name)!;
  }
  vi.stubGlobal("document", { querySelector: control });
  vi.stubGlobal("window", {});
  vi.stubGlobal("HUB_ORIGIN", origin);
  vi.stubGlobal("fetch", async () => Response.json({ ready: true }));
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  host.getLocalStorage.mockResolvedValueOnce("").mockResolvedValueOnce(JSON.stringify({ address: origin, key: "a".repeat(43) }));
  host.setLocalStorage.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await import("./main");
  const teach = control("#teach");
  await vi.waitFor(() => expect(teach.hidden).toBe(false));
  await teach.onclick!();
  expect(teach.disabled).toBe(false);
  expect(control("aside").textContent).toContain("Tap Teach again");
  expect(reload).not.toHaveBeenCalled();
  await teach.onclick!();
  expect(host.setLocalStorage.mock.calls.slice(1)).toEqual([["nimis.patterns", ""], ["nimis.patterns", ""]]);
  expect(reload).toHaveBeenCalledTimes(1);
});
