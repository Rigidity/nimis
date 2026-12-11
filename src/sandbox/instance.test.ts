import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listenOnFreePort, lockFolder, portFree } from "./instance";

const run = promisify(execFile);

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

  it("replaces a lock file that isn't a database", () => {
    writeFileSync(join(dir, "sandbox.lock"), JSON.stringify({ pid: 1, url: "http://127.0.0.1:4791" }));
    const result = lockFolder(dir);
    expect("lock" in result).toBe(true);
    if ("lock" in result) result.lock.release();
  });

  it("reports a folder it can't lock as an error, not as held", () => {
    expect(() => lockFolder(join(dir, "missing"))).toThrow(/^Could not lock/);
  });

  // Holds the folder in a child process, printing "locked" or "refused" and holding a won lock until killed or done.
  // Run with node directly rather than the tsx CLI, which runs the script in a child that a kill wouldn't reach.
  // From the repo root, where `--import tsx` resolves (the test setup moves into a temporary folder).
  const node = (script: string, ...args: string[]) =>
    [process.execPath, ["--import", "tsx", script, ...args], { cwd: resolve(import.meta.dirname, "../..") }] as const;
  function writeScript(): string {
    const script = join(dir, "hold.mts");
    writeFileSync(
      script,
      `import { lockFolder } from ${JSON.stringify(resolve(import.meta.dirname, "instance.ts"))};
       const result = lockFolder(process.argv[2]);
       console.log("lock" in result ? "locked" : "refused");
       await new Promise((r) => setTimeout(r, Number(process.argv[3])));`,
    );
    return script;
  }

  it("is free again once its holder is killed", async () => {
    const data = join(dir, "data");
    mkdirSync(data);
    const child = spawn(...node(writeScript(), data, "60000"));
    await new Promise<void>((r) => child.stdout.once("data", () => r()));
    expect("owner" in lockFolder(data)).toBe(true);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const after = lockFolder(data);
    expect("lock" in after).toBe(true);
    if ("lock" in after) after.lock.release();
  });

  it("goes to exactly one of several sandboxes starting at once", async () => {
    const data = join(dir, "data");
    mkdirSync(data);
    const script = writeScript();
    for (let trial = 0; trial < 3; trial++) {
      const results = await Promise.all(Array.from({ length: 6 }, () => run(...node(script, data, "1500"))));
      expect(results.map((r) => r.stdout.trim()).sort()).toEqual(["locked", "refused", "refused", "refused", "refused", "refused"]);
    }
  }, 60_000);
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
