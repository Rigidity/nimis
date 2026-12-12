import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCall } from "./httpApi";

let server: Server | null = null;
afterEach(() => server?.close());

async function serve(fn: (...args: unknown[]) => unknown, limit?: number): Promise<string> {
  server = createServer((req, res) => void serveCall(req, res, fn, limit));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("serveCall", () => {
  it("passes the arguments and answers with the result or the error", async () => {
    const base = await serve((a, b) => {
      if (a === "fail") throw new Error("nope");
      return { a, b };
    });
    const ok = await fetch(base, { method: "POST", body: JSON.stringify(["x", 2]) });
    expect(await ok.json()).toEqual({ a: "x", b: 2 });
    const failed = await fetch(base, { method: "POST", body: JSON.stringify(["fail"]) });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "nope" });
    expect((await fetch(base, { method: "POST", body: "{" })).status).toBe(400);
  });

  it("refuses a body over the limit without running the call", async () => {
    const fn = vi.fn();
    const base = await serve(fn, 100);
    const res = await fetch(base, { method: "POST", body: JSON.stringify(["x".repeat(200)]) }).catch(() => null);
    // The answer is 413, unless the connection is torn down before it's read.
    if (res) expect(res.status).toBe(413);
    expect(fn).not.toHaveBeenCalled();
  });
});
