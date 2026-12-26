import { afterEach, expect, it, vi } from "vitest";
import { post } from "./request";

afterEach(() => { vi.unstubAllGlobals(); });

it("turns malformed connection and audio responses into recoverable errors", async () => {
  vi.stubGlobal("HUB_ORIGIN", "https://computer.example");
  for (const value of [null, 42, { message: "bad proxy" }, { reply: "wrong status" }]) {
    vi.stubGlobal("fetch", async () => Response.json(value, { status: 502 }));
    for (const length of [0, 8000]) {
      const result = await post("test", new Float32Array(length), false, new AbortController().signal);
      expect(result).toHaveProperty("error");
    }
  }
});
