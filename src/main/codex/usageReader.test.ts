import { describe, expect, it } from "vitest";
import { FakeCodexServer } from "./fakeServer";
import { readCodexUsage } from "./usageReader";

describe("readCodexUsage", () => {
  it("reads the limits from an app server with no thread, then closes it", async () => {
    const server = new FakeCodexServer();
    const report = await readCodexUsage(new AbortController().signal, () => server);
    expect(report).toMatchObject({ windows: [{ id: "five_hour", utilization: 0.12 }], codex: { readAt: expect.any(Number) } });
    expect(server.requests.map((r) => r.method)).toEqual(["initialize", "account/rateLimits/read"]);
    expect(server.closed).toBe(true);
  });

  it("fails, closing the app server, when the read fails", async () => {
    const server = new FakeCodexServer({ "account/rateLimits/read": () => { throw new Error("not signed in"); } });
    await expect(readCodexUsage(new AbortController().signal, () => server)).rejects.toThrow();
    expect(server.closed).toBe(true);
  });

  it("gives up when cancelled", async () => {
    const server = new FakeCodexServer({ "account/rateLimits/read": () => new Promise(() => {}) });
    const abort = new AbortController();
    const reading = readCodexUsage(abort.signal, () => server);
    abort.abort();
    await expect(reading).rejects.toThrow("cancelled");
    expect(server.closed).toBe(true);
  });
});
