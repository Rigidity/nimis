import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listenOnFreePort, lockFolder, portFree } from "./instance";

describe("data folder lock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimis-lock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const owner = () => JSON.parse(readFileSync(join(dir, "sandbox.json"), "utf8"));

  it("goes to one holder at a time, and the next one is told who holds it", () => {
    const first = lockFolder(dir);
    if (!("lock" in first)) throw new Error("not locked");
    first.lock.recordUrl("http://127.0.0.1:4791");
    expect(owner()).toEqual({ pid: process.pid, url: "http://127.0.0.1:4791" });
    expect(lockFolder(dir)).toEqual({ owner: { pid: process.pid, url: "http://127.0.0.1:4791" } });

    first.lock.release();
    expect(existsSync(join(dir, "sandbox.json"))).toBe(false);
    const second = lockFolder(dir);
    expect("lock" in second).toBe(true);
    if ("lock" in second) second.lock.release();
  });

  it("reports a lock file that isn't a database as an error, not as held", () => {
    writeFileSync(join(dir, "sandbox.lock"), JSON.stringify({ pid: 1 }));
    expect(() => lockFolder(dir)).toThrow(/^Could not lock .*delete .*sandbox\.lock/);
  });

  it("reports a folder it can't lock as an error, not as held", () => {
    expect(() => lockFolder(join(dir, "missing"))).toThrow(/^Could not lock/);
  });

  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });

  /**
   * A process that locks each folder it's sent and answers "locked" or "refused", holding what it locked
   * until it's killed. Node runs the TypeScript itself: tsx would run it in a child that a kill wouldn't reach.
   */
  function locker() {
    const script = `
      const { lockFolder } = await import(${JSON.stringify(resolve(import.meta.dirname, "instance.ts"))});
      const { createInterface } = await import("node:readline");
      console.log("ready");
      for await (const folder of createInterface({ input: process.stdin })) console.log("lock" in lockFolder(folder) ? "locked" : "refused");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const answer = async () => (await lines.next()).value as string | undefined;
    return { child, answer, lock: (folder: string) => child.stdin.write(folder + "\n") };
  }

  it("is free again once its holder is killed", async () => {
    const { child, answer, lock } = locker();
    expect(await answer()).toBe("ready");
    lock(dir);
    expect(await answer()).toBe("locked");
    expect("owner" in lockFolder(dir)).toBe(true);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const after = lockFolder(dir);
    expect("lock" in after).toBe(true);
    if ("lock" in after) after.lock.release();
  });

  it("goes to exactly one of several sandboxes starting at once", async () => {
    const lockers = Array.from({ length: 6 }, locker);
    // Started already, so that they all go for each folder at the same moment.
    expect(await Promise.all(lockers.map((l) => l.answer()))).toEqual(Array(6).fill("ready"));
    for (let trial = 0; trial < 20; trial++) {
      const data = join(dir, `data-${trial}`);
      mkdirSync(data);
      for (const l of lockers) l.lock(data);
      const results = await Promise.all(lockers.map((l) => l.answer()));
      expect(results.sort(), `trial ${trial}`).toEqual(["locked", "refused", "refused", "refused", "refused", "refused"]);
    }
  });
});

describe("free port search", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function occupy(): Promise<number> {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as { port: number }).port;
  }

  it("sees a port something is listening on as taken", async () => {
    const port = await occupy();
    expect(await portFree(port)).toBe(false);
  });

  it("skips ports that are in use and returns the first it can listen on", async () => {
    const tried: number[] = [];
    const listen = async (port: number) => (tried.push(port), true);
    const port = await listenOnFreePort([1, 2, 3], listen, async (p) => p !== 1);
    expect(port).toBe(2);
    expect(tried).toEqual([2]);
  });

  it("moves on when a port is taken between the check and listening", async () => {
    const listen = async (port: number) => port === 3;
    expect(await listenOnFreePort([1, 2, 3], listen, async () => true)).toBe(3);
  });

  it("returns null when every candidate is taken", async () => {
    expect(await listenOnFreePort([1, 2], async () => false, async () => true)).toBeNull();
  });
});
