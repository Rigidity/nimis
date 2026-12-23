import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ on: true, toast: vi.fn() }));
vi.mock("./httpBridge", async (original) => ({ ...(await original<typeof import("./httpBridge")>()), viaHttp: () => http.on }));
vi.mock("sonner", async (original) => ({ ...(await original<typeof import("sonner")>()), toast: http.toast }));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenuItem: ({ children }: { children: unknown }) => children,
  ContextMenuSeparator: () => null,
}));

beforeEach(() => {
  vi.resetModules();
  http.on = true;
});
afterEach(() => vi.unstubAllGlobals());

/** The page of a device on `device`, once it has asked a Nimis running on `host`. */
async function page(host: string, device: string) {
  vi.stubGlobal("navigator", { platform: device });
  vi.stubGlobal("window", { nimis: { hostPlatform: async () => host, openThreadIn: async () => {} } });
  await (await import("./hostPlatform")).loadHostPlatform();
}

it("asks again after a failure, and only until the host answers", async () => {
  const ask = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("darwin");
  vi.stubGlobal("window", { nimis: { hostPlatform: ask } });
  const { hostPlatform, loadHostPlatform } = await import("./hostPlatform");
  await expect(loadHostPlatform()).rejects.toThrow("offline");
  expect(hostPlatform()).toBeNull();
  await loadHostPlatform();
  await loadHostPlatform();
  expect(hostPlatform()).toBe("darwin");
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each([
  ["linux", "iPhone", "your file manager"],
  ["linux", "MacIntel", "your file manager"],
  ["darwin", "Linux x86_64", "Finder"],
])("names the file manager of the computer running Nimis (%s), not the device showing it (%s)", async (host, device, name) => {
  await page(host, device);
  const { OpenInMenuItems } = await import("./OpenIn");
  expect(renderToStaticMarkup(createElement(OpenInMenuItems, { threadId: "t", apps: null }))).toContain(`Show in ${name}`);
  const { openThreadIn } = await import("./threadActions");
  http.toast.mockClear();
  await openThreadIn("t", "finder", null);
  expect(http.toast).toHaveBeenCalledWith(`Shown in ${name} on the computer running Nimis.`);
});

it.each([
  ["the Mac app", "MacIntel", 0, false, /System Settings → Privacy & Security → Microphone/],
  ["a Mac's browser", "MacIntel", 0, true, /System Settings → Privacy & Security → Microphone/],
  ["the Linux app", "Linux x86_64", 0, false, /under Input in your Sound settings/],
  ["a browser on Linux", "Linux x86_64", 0, true, /for this site in your browser's settings/],
  ["a phone", "iPhone", 5, true, /for this site in your browser's settings/],
  ["an iPad", "MacIntel", 5, true, /for this site in your browser's settings/],
])("says how to allow the microphone in %s", async (_, device, maxTouchPoints, viaHttp, message) => {
  http.on = viaHttp;
  vi.stubGlobal("navigator", { platform: device, maxTouchPoints, mediaDevices: { getUserMedia: async () => { throw new DOMException("no", "NotAllowedError"); } } });
  const { openMicrophone } = await import("./audio");
  await expect(openMicrophone()).rejects.toThrow(message);
});
