import { describe, expect, it } from "vitest";
import { normalizeUrl } from "@shared/types";
import { acceptsDialog, allowedBrowserUrl, awaitLoad, allowsNavigation, CONSOLE_LIMIT, keyEventParams, laidOut, popupTarget, pushConsole, sameShape } from "./browser";
import { PAGE_SCRIPT, pageCall } from "./browserPage";

describe("normalizeUrl", () => {
  it("keeps URLs with a scheme", () => {
    expect(normalizeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(normalizeUrl("  http://localhost:5173  ")).toBe("http://localhost:5173/");
    expect(normalizeUrl("file:///tmp/index.html")).toBe("file:///tmp/index.html");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });

  it("adds http to local hosts and https to the rest", () => {
    expect(normalizeUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeUrl("127.0.0.1:8080/app")).toBe("http://127.0.0.1:8080/app");
    expect(normalizeUrl("example.com")).toBe("https://example.com/");
    expect(normalizeUrl("docs.example.com/path")).toBe("https://docs.example.com/path");
  });

  it("refuses what isn't a URL", () => {
    expect(normalizeUrl("")).toBeNull();
    expect(normalizeUrl("hello world")).toBeNull();
    expect(normalizeUrl("justaword")).toBeNull();
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("allowedBrowserUrl", () => {
  it("allows web pages and files, and nothing that runs script or reaches the browser's own pages", () => {
    expect(allowedBrowserUrl("https://example.com")).toBe(true);
    expect(allowedBrowserUrl("http://localhost:3000")).toBe(true);
    expect(allowedBrowserUrl("file:///tmp/a.html")).toBe(true);
    expect(allowedBrowserUrl("about:blank")).toBe(true);
    expect(allowedBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(allowedBrowserUrl("data:text/html,<script>1</script>")).toBe(false);
    expect(allowedBrowserUrl("chrome://settings")).toBe(false);
    expect(allowedBrowserUrl("devtools://devtools")).toBe(false);
    expect(allowedBrowserUrl("not a url")).toBe(false);
  });
});

describe("what the page may do", () => {
  it("keeps the main frame on allowed URLs, and leaves frames inside the page alone", () => {
    expect(allowsNavigation("https://example.com/next", true)).toBe(true);
    expect(allowsNavigation("javascript:alert(1)", true)).toBe(false);
    expect(allowsNavigation("chrome://settings", true)).toBe(false);
    expect(allowsNavigation("about:srcdoc", false)).toBe(true);
    expect(allowsNavigation("blob:https://example.com/123", false)).toBe(true);
  });

  it("opens new-window links to web pages in the same page and drops the rest", () => {
    expect(popupTarget("https://example.com/help")).toBe("https://example.com/help");
    expect(popupTarget("http://localhost:3000/")).toBe("http://localhost:3000/");
    expect(popupTarget("about:blank")).toBeNull();
    expect(popupTarget("")).toBeNull();
    expect(popupTarget("file:///etc/passwd")).toBeNull();
    expect(popupTarget("javascript:alert(1)")).toBeNull();
  });

  it("accepts alerts and leaving the page, and dismisses confirms and prompts", () => {
    expect(acceptsDialog("alert")).toBe(true);
    expect(acceptsDialog("beforeunload")).toBe(true);
    expect(acceptsDialog("confirm")).toBe(false);
    expect(acceptsDialog("prompt")).toBe(false);
  });
});

describe("keyEventParams", () => {
  it("maps named keys, with text only for keys that type", () => {
    expect(keyEventParams("Enter")).toEqual({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, text: "\r" });
    expect(keyEventParams("escape")).toEqual({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, modifiers: 0 });
    expect(keyEventParams("Down").key).toBe("ArrowDown");
    expect(keyEventParams("F5")).toMatchObject({ key: "F5", windowsVirtualKeyCode: 116 });
  });

  it("maps characters and modifiers", () => {
    expect(keyEventParams("a")).toEqual({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0, text: "a" });
    expect(keyEventParams("Shift+a")).toEqual({ key: "A", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 8, text: "A" });
    // With Control or Meta a key is a shortcut and types nothing; on macOS editing shortcuts are named commands.
    expect(keyEventParams("Meta+a", false)).toEqual({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 4 });
    expect(keyEventParams("Meta+a", true)).toEqual({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 4, commands: ["selectAll"] });
    expect(keyEventParams("Meta+Shift+a", true).commands).toBeUndefined();
    expect(keyEventParams("Shift+Tab")).toMatchObject({ key: "Tab", modifiers: 8 });
    expect(keyEventParams("Control+Shift+ArrowLeft").modifiers).toBe(10);
    expect(keyEventParams("+")).toMatchObject({ key: "+", text: "+" });
    expect(keyEventParams("Shift++")).toMatchObject({ key: "+", modifiers: 8 });
  });

  it("refuses keys it doesn't know", () => {
    expect(() => keyEventParams("Hyper+a")).toThrow(/Unknown modifier/);
    expect(() => keyEventParams("Banana")).toThrow(/Unknown key/);
  });
});

describe("awaitLoad", () => {
  it("throws for a load that fails in time, and lets a slow one keep loading", async () => {
    await expect(awaitLoad(Promise.resolve("boom"), 50)).rejects.toThrow("The page didn't load: boom.");
    await expect(awaitLoad(new Promise(() => {}), 10)).resolves.toBeUndefined();
    await expect(awaitLoad(new Promise((r) => setTimeout(() => r("late"), 40)), 10)).resolves.toBeUndefined();
    await expect(awaitLoad(Promise.resolve(null), 50)).resolves.toBeUndefined();
    // With no timeout it doesn't wait at all, even for a failure.
    await expect(awaitLoad(Promise.resolve("boom"), 0)).resolves.toBeUndefined();
  });
});

describe("pushConsole", () => {
  it("keeps the newest messages and shortens long ones", () => {
    const buffer: string[] = [];
    for (let i = 0; i < CONSOLE_LIMIT + 5; i++) pushConsole(buffer, `line ${i}`);
    expect(buffer).toHaveLength(CONSOLE_LIMIT);
    expect(buffer[0]).toBe("line 5");
    pushConsole(buffer, "x".repeat(5000));
    expect(buffer.at(-1)!.length).toBeLessThan(2100);
  });
});

describe("the page helper script", () => {
  it("is valid JavaScript, and a call passes its arguments as JSON", () => {
    expect(() => new Function(PAGE_SCRIPT)).not.toThrow();
    const call = pageCall("point", { ref: 'e1"); alert(1); ("' });
    expect(() => new Function(call)).not.toThrow();
    expect(call.endsWith('globalThis.__nimis.point({"ref":"e1\\"); alert(1); (\\""})')).toBe(true);
  });
});

describe("taking a screenshot of a resized page", () => {
  it("waits until the page lays out in the bounds and zoom it was given", () => {
    // A 541×433 view at a 1280 px desktop width (zoom 541 / 1280).
    const zoom = 541 / 1280;
    expect(laidOut({ width: 1280, height: 1024 }, { width: 541, height: 433 }, zoom)).toBe(true);
    // Still at the old zoom and height, or the old width at the new zoom: not yet.
    expect(laidOut({ width: 1280, height: 2058 }, { width: 541, height: 433 }, zoom)).toBe(false);
    expect(laidOut({ width: 541, height: 870 }, { width: 390, height: 845 }, 1)).toBe(false);
    // With the window zoomed to 125% the page's zoom carries it, and so do the bounds.
    expect(laidOut({ width: 1280, height: 1024 }, { width: 676, height: 541 }, (541 / 1280) * 1.25)).toBe(true);
  });

  it("knows a frame drawn at the old size by its shape", () => {
    // Captured in device pixels at twice the size: the same shape.
    expect(sameShape({ width: 1082, height: 866 }, { width: 1280, height: 1024 })).toBe(true);
    // The tall desktop frame from before a cap or a switch to a phone width.
    expect(sameShape({ width: 1082, height: 1740 }, { width: 1280, height: 1024 })).toBe(false);
    expect(sameShape({ width: 1082, height: 1740 }, { width: 390, height: 845 })).toBe(false);
    expect(sameShape({ width: 0, height: 0 }, { width: 390, height: 845 })).toBe(false);
  });
});
