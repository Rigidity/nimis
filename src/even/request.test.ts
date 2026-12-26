import { afterEach, expect, it, vi } from "vitest";
import { post, questions } from "./request";

afterEach(() => { vi.unstubAllGlobals(); });

it("sends stop checks only to the stop endpoint, without cookies or redirects", async () => {
  vi.stubGlobal("HUB_ORIGIN", "https://computer.example");
  const send = vi.fn(async () => Response.json({ ignored: true }));
  vi.stubGlobal("fetch", send);
  for (const stopOnly of [true, false]) {
    await questions("test")(new Float32Array(8000), stopOnly, new AbortController().signal);
    expect(send).toHaveBeenLastCalledWith("https://computer.example/even/audio" + (stopOnly ? "/stop" : ""),
      expect.objectContaining({ method: "POST", credentials: "omit", redirect: "error",
        headers: { authorization: "Bearer test", "content-type": "application/octet-stream" } }));
  }
  expect(send).toHaveBeenCalledTimes(2);
});

it("warns against repeating a possibly delivered question after a connection loss", async () => {
  vi.stubGlobal("HUB_ORIGIN", "https://computer.example");
  vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
  const signal = new AbortController().signal;
  expect(await post("test", new Float32Array(8000), false, signal)).toEqual({ error: expect.stringContaining("before repeating") });
  expect(await post("test", new Float32Array(), false, signal)).toEqual({ error: expect.stringContaining("Tailscale") });
});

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
