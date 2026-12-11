import { describe, expect, it } from "vitest";
import { toolResultParts, toolResultText, usageAt } from "./types";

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
