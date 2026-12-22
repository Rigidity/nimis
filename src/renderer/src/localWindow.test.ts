import { afterEach, expect, it, vi } from "vitest";
import { viaHttp } from "./httpBridge";
import { localWindow } from "./localWindow";

vi.mock("./httpBridge", () => ({ viaHttp: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it("is the desktop app or a sandbox's own page, never a paired device's", () => {
  const page = (http: boolean, meta: string | null) => {
    vi.mocked(viaHttp).mockReturnValue(http);
    vi.stubGlobal("location", { origin: "http://mac:4780" });
    vi.stubGlobal("document", { querySelector: () => meta === null ? null : { content: meta } });
    return localWindow();
  };
  expect(page(false, null)).toBe(true);
  expect(page(true, "http://mac:4780")).toBe(true);
  expect(page(true, null)).toBe(false);
  expect(page(true, "http://127.0.0.1:4943")).toBe(false);
});
