import { afterEach, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ setLocalStorage: vi.fn(), getLocalStorage: vi.fn() }));
vi.mock("@evenrealities/even_hub_sdk", () => ({ waitForEvenAppBridge: async () => host }));
vi.mock("./plugin", () => ({ connect: async () => async () => true }));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.resetModules(); });

function page(web = false, protocol = "https:") {
  const origin = "https://computer.example";
  const controls = new Map<string, { disabled: boolean; hidden: boolean; textContent?: string; value?: string; onclick?: () => Promise<void> }>();
  function control(name: string) {
    if (!controls.has(name)) controls.set(name, { disabled: false, hidden: true });
    return controls.get(name)!;
  }
  vi.stubGlobal("document", { querySelector: control });
  vi.stubGlobal("window", {});
  vi.stubGlobal("HUB_ORIGIN", origin);
  vi.stubGlobal("HUB_WEB", web);
  const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ready: true }));
  vi.stubGlobal("fetch", post);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload, protocol });
  return { origin, reload, post, control };
}

it("lets the wearer retry Teach again without clearing the token if storage fails", async () => {
  const { origin, reload, control } = page();
  host.getLocalStorage.mockResolvedValueOnce("").mockResolvedValueOnce(JSON.stringify({ address: origin, key: "a".repeat(43) }));
  host.setLocalStorage.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await import("./main");
  const teach = control("#teach");
  await vi.waitFor(() => expect(teach.hidden).toBe(false));
  await teach.onclick!();
  expect(teach.disabled).toBe(false);
  expect(teach.textContent).toBe("Restart teaching");
  expect(control("aside").textContent).toContain("Tap Restart teaching");
  expect(reload).not.toHaveBeenCalled();
  await teach.onclick!();
  expect(host.setLocalStorage.mock.calls).toEqual([["nimis.patterns", ""], ["nimis.patterns", ""]]);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("hides the token form and refuses insecure QR pages", async () => {
  const { control, post } = page(true, "http:");
  await import("./main");
  expect(control("output").textContent).toContain("HTTPS");
  expect(control("section").hidden).toBe(true);
  expect(post).not.toHaveBeenCalled();
});

it.each([true, false])("stores QR credentials only at the HTTPS origin (saved: %s)", async saved => {
  const { control, post, origin, reload } = page(true);
  const key = "b".repeat(43);
  const data = new Map<string, string>();
  if (saved) data.set("nimis.connection", JSON.stringify({ address: origin, key }));
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => data.get(name),
    setItem: (name: string, value: string) => data.set(name, value),
    removeItem: (name: string) => data.delete(name),
  });
  await import("./main");
  if (!saved) {
    await vi.waitFor(() => expect(control("button").onclick).toBeDefined());
    expect(control("#forget").hidden).toBe(true);
    control("input").value = key;
    await control("button").onclick!();
  }
  await vi.waitFor(() => expect(control("#teach").hidden).toBe(false));
  expect(post).toHaveBeenCalledTimes(1);
  const [url, init] = post.mock.calls[0];
  expect(url).toBe(origin + "/even/audio");
  expect(init.credentials).toBe("omit");
  expect(init.body).toHaveProperty("byteLength", 0);
  expect(init.headers).toMatchObject({ authorization: "Bearer " + key });
  expect(data.get("nimis.connection")).toBe(JSON.stringify({ address: origin, key }));
  expect(control("#forget").hidden).toBe(false);
  await control("#forget").onclick!();
  expect(reload).toHaveBeenCalled();
  expect(data.size).toBe(0);
  expect(host.getLocalStorage).not.toHaveBeenCalled();
  expect(host.setLocalStorage).not.toHaveBeenCalled();
});

it("can forget a different computer's token without sending it", async () => {
  const { control, post } = page();
  host.getLocalStorage.mockResolvedValueOnce("").mockResolvedValueOnce(JSON.stringify({ address: "https://old.example", key: "a".repeat(43) }));
  host.setLocalStorage.mockResolvedValue(true);
  await import("./main");
  await vi.waitFor(() => expect(control("#forget").hidden).toBe(false));
  expect(post).not.toHaveBeenCalled();
  await control("#forget").onclick!();
  expect(host.setLocalStorage).toHaveBeenCalledWith("nimis.connection", "");
});

it("explains how to retry the saved token after a network error", async () => {
  const { control, origin, post } = page();
  host.getLocalStorage.mockResolvedValueOnce("").mockResolvedValueOnce(JSON.stringify({ address: origin, key: "c".repeat(43) }));
  post.mockRejectedValueOnce(new Error("offline"));
  await import("./main");
  await vi.waitFor(() => expect(control("output").textContent).toContain("retry the saved token"));
  control("input").value = "";
  await control("button").onclick!();
  expect(control("#teach").hidden).toBe(false);
});
