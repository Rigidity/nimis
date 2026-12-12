import { describe, expect, it } from "vitest";
import {
  DEFAULT_SNOOZE_MINUTES,
  isBrowserViewport,
  parseSnoozeLength,
  snoozeLabel,
  toolResultParts,
  toolResultText,
  usageAt,
  placePage,
  viewportLayout,
} from "./types";

describe("placePage", () => {
  it("lays the page out at its viewport's width whatever the window's zoom", () => {
    for (const windowZoom of [1, 1.5, 0.8]) {
      const desktop = placePage({ x: 100, y: 50, width: 640, height: 800 }, windowZoom, "desktop");
      expect(desktop.width / desktop.zoom).toBeCloseTo(1280, 0);
      expect(desktop).toMatchObject({ x: Math.round(100 * windowZoom), y: Math.round(50 * windowZoom), width: Math.round(640 * windowZoom) });
      const phone = placePage({ x: 0, y: 0, width: 1000, height: 800 }, windowZoom, 390);
      expect(phone.width / phone.zoom).toBeCloseTo(390, 0);
      const fit = placePage({ x: 0, y: 0, width: 500, height: 800 }, windowZoom, "fit");
      expect(fit.width / fit.zoom).toBeCloseTo(500, 0);
    }
  });

  it("lays out narrower where the window's zoom would take the page's below a quarter", () => {
    // The side panel's narrowest is 320 px, a quarter of 1280; zoomed out to 0.8 the page can't follow.
    const placed = placePage({ x: 0, y: 0, width: 320, height: 800 }, 0.8, "desktop");
    expect(placed.zoom).toBe(0.25);
    expect(placed.width / placed.zoom).toBe(1024);
  });

  it("centres a narrower fixed width in window pixels", () => {
    expect(placePage({ x: 200, y: 40, width: 1000, height: 800 }, 2, 390)).toEqual({ x: 1010, y: 80, width: 780, height: 1600, zoom: 2 });
  });
});

describe("viewportLayout", () => {
  it("lays a desktop page out at 1280 or wider, scaled down to fit a narrow panel and filling a wide one", () => {
    expect(viewportLayout(640, 400, "desktop")).toEqual({ x: 0, y: 0, width: 640, height: 400, zoom: 0.5 });
    expect(viewportLayout(1600, 900, "desktop")).toEqual({ x: 0, y: 0, width: 1600, height: 900, zoom: 1 });
  });

  it("lays a fixed width out no taller than a screen that wide, at the top of a taller panel", () => {
    // The panel from the report: 541×870 laid a desktop page out at 1280×2058.
    const desktop = viewportLayout(541, 870, "desktop");
    expect(desktop).toMatchObject({ x: 0, y: 0, width: 541 });
    expect(desktop.width / desktop.zoom).toBeCloseTo(1280, 0);
    expect(desktop.height / desktop.zoom).toBeCloseTo(1024, 0);
    expect(viewportLayout(1600, 1800, "desktop")).toEqual({ x: 0, y: 0, width: 1600, height: 1280, zoom: 1 });
    // A phone is tall (19.5:9) and a tablet 4:3, in portrait.
    expect(viewportLayout(541, 2000, 390)).toEqual({ x: 75, y: 0, width: 390, height: 845, zoom: 1 });
    expect(viewportLayout(1000, 2000, 768)).toEqual({ x: 116, y: 0, width: 768, height: 1024, zoom: 1 });
    // A desktop page stays landscape when a tiny panel lays it out narrower than 1024.
    const tiny = viewportLayout(200, 2000, "desktop");
    expect(tiny.width / tiny.zoom).toBe(800);
    expect(tiny.height / tiny.zoom).toBe(640);
    // A shorter panel is the limit, as before.
    expect(viewportLayout(541, 600, 390).height).toBe(600);
  });

  it("fills a tall panel when fitting it", () => {
    expect(viewportLayout(500, 2000, "fit")).toEqual({ x: 0, y: 0, width: 500, height: 2000, zoom: 1 });
  });

  it("fits the panel at full size", () => {
    expect(viewportLayout(500, 700, "fit")).toEqual({ x: 0, y: 0, width: 500, height: 700, zoom: 1 });
  });

  it("lays a fixed width out exactly, centred in a wider panel and scaled down in a narrower one", () => {
    expect(viewportLayout(1000, 800, 390)).toEqual({ x: 305, y: 0, width: 390, height: 800, zoom: 1 });
    expect(viewportLayout(384, 500, 768)).toEqual({ x: 0, y: 0, width: 384, height: 500, zoom: 0.5 });
  });

  it("never scales below a quarter, so a tiny panel lays the page out narrower instead", () => {
    const tiny = viewportLayout(200, 400, "desktop");
    expect(tiny.zoom).toBe(0.25);
    expect(tiny.width / tiny.zoom).toBe(800);
    expect(viewportLayout(0, 0, "desktop")).toEqual({ x: 0, y: 0, width: 0, height: 0, zoom: 1 });
  });

  it("accepts only the viewports a page may have", () => {
    expect([ "desktop", "fit", 390, 3840 ].map(isBrowserViewport)).toEqual([true, true, true, true]);
    expect([ "mobile", 12, 390.5, 5000, null ].map(isBrowserViewport)).toEqual([false, false, false, false, false]);
  });
});

describe("usageAt", () => {
  it("counts a window whose reset time has passed as empty, and leaves the others", () => {
    const usage = {
      windows: [
        { id: "five_hour", utilization: 0.95, resetsAt: 1000, status: "rejected" },
        { id: "seven_day", utilization: 0.4, resetsAt: 5000, status: "allowed" },
      ],
      at: 0,
    };
    expect(usageAt(usage, 2000).windows).toEqual([
      { id: "five_hour", utilization: 0, resetsAt: 1000, status: "allowed" },
      { id: "seven_day", utilization: 0.4, resetsAt: 5000, status: "allowed" },
    ]);
  });
});

describe("toolResultParts", () => {
  it("splits images out of the text, in either content shape, and leaves a placeholder for ones it won't show", () => {
    const content = [
      { type: "text", text: "Saved page.png" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
      { type: "image", data: "BBB", mimeType: "image/jpeg" },
      { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "CCC" } },
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
    ];
    expect(toolResultParts(content, "t")).toEqual({
      text: "Saved page.png\n[image]\n[image]",
      images: [
        { kind: "inline", url: "data:image/png;base64,AAA" },
        { kind: "inline", url: "data:image/jpeg;base64,BBB" },
      ],
    });
    // The backend's link detection still sees a placeholder.
    expect(toolResultText(content.slice(0, 2))).toBe("Saved page.png\n[image]");
  });

  it("shows a stored image from the file nimis saved it to, and a placeholder for one stored without", () => {
    const content = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" }, nimisImage: "abc.png" },
      { type: "image", data: "", mimeType: "image/webp", nimisImage: "def.webp" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
    ];
    expect(toolResultParts(content, "t")).toEqual({
      text: "[image]",
      images: [
        { kind: "file", threadId: "t", name: "abc.png" },
        { kind: "file", threadId: "t", name: "def.webp" },
      ],
    });
  });

  it("passes plain text through", () => {
    expect(toolResultParts("ok", "t")).toEqual({ text: "ok", images: [] });
  });
});

describe("snooze lengths", () => {
  it("reads lengths typed in Settings as minutes", () => {
    expect(parseSnoozeLength("45m")).toBe(45);
    expect(parseSnoozeLength("90")).toBe(90);
    expect(parseSnoozeLength(" 2h ")).toBe(120);
    expect(parseSnoozeLength("1.5 hours")).toBe(90);
    expect(parseSnoozeLength("3 Days")).toBe(4320);
    expect(parseSnoozeLength("1w")).toBe(10080);
    expect(parseSnoozeLength("30 min")).toBe(30);
  });

  it("refuses what isn't a length, or is out of range", () => {
    for (const text of ["", "soon", "2x", "-1h", "0m", "2 years", "53w", "1h30m"]) expect(parseSnoozeLength(text)).toBeNull();
  });

  it("names a length in its largest whole unit", () => {
    expect(snoozeLabel(1)).toBe("1 minute");
    expect(snoozeLabel(90)).toBe("90 minutes");
    expect(snoozeLabel(60)).toBe("1 hour");
    expect(snoozeLabel(4320)).toBe("3 days");
    expect(snoozeLabel(10080)).toBe("1 week");
    expect(snoozeLabel(DEFAULT_SNOOZE_MINUTES[0])).toBe("1 hour");
  });
});
