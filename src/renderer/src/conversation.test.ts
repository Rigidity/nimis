import { describe, expect, it } from "vitest";
import { conversationReadings } from "./conversation";

/** The page a reading is from, as the Mac tells (readingPage in src/main/readAloud.ts). */
const readingPage = (reading: string) => reading.slice(0, reading.indexOf("/"));

describe("conversationReadings", () => {
  it("numbers each conversation's readings under the page, so a new one replaces what an old one left", () => {
    const next = conversationReadings("conversation-abc");
    const first = next();
    const second = next();
    expect(first("1-0")).toBe("conversation-abc/1-1-0");
    expect(second("1-0")).not.toBe(first("1-0"));
    // The same page, so the Mac lets one replace the other (not another page's, such as Read aloud's player).
    expect(readingPage(second("1-0"))).toBe(readingPage(first("1-0")));
    expect(readingPage(conversationReadings("conversation-xyz")()("1-0"))).not.toBe(readingPage(first("1-0")));
  });
});
