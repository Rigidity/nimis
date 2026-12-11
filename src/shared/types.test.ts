import { describe, expect, it } from "vitest";
import { DEFAULT_SNOOZE_MINUTES, parseSnoozeLength, snoozeLabel, toolResultParts, toolResultText, usageAt } from "./types";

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
