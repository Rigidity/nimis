import { type ChildProcess, execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readAfterExit, tempDir } from "../../test/helpers";
import type { SessionChild } from "../sessionProcesses";
import { processTransport } from "./rpc";

afterEach(() => vi.unstubAllEnvs());

describe("processTransport", () => {
  it("starts the app server in a process group of its own and records it", async () => {
    const dir = tempDir();
    // A stand-in for the Codex CLI that waits for its stdin to close, as the app server does.
    const codex = join(dir, "codex");
    writeFileSync(codex, "#!/bin/sh\ncat > /dev/null\n");
    chmodSync(codex, 0o755);
    vi.stubEnv("NIMIS_CODEX", codex);
    const tracked: SessionChild[] = [];
    const transport = processTransport(dir, (child) => tracked.push(child));
    expect(tracked).toHaveLength(1);
    const pid = tracked[0].pid!;
    expect(Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim())).toBe(pid);
    await transport.close();
  });

  it("starts a particular binary with its arguments when it's given one", async () => {
    const dir = tempDir();
    const codex = join(dir, "other-codex");
    writeFileSync(codex, `#!/bin/sh\necho "$@" > "${join(dir, "args")}"\ncat > /dev/null\n`);
    chmodSync(codex, 0o755);
    vi.stubEnv("NIMIS_CODEX", "/nowhere/codex");
    const transport = processTransport(dir, undefined, { binary: codex, args: ["-c", "a=b"] });
    await vi.waitFor(() => expect(readFileSync(join(dir, "args"), "utf8")).toBe("app-server -c a=b\n"));
    await transport.close();
  });

  it("adds to the app server's environment", async () => {
    const dir = tempDir();
    const codex = join(dir, "codex");
    writeFileSync(codex, `#!/bin/sh\necho "$CARGO_BUILD_JOBS $KEPT" > "${join(dir, "env")}"\ncat > /dev/null\n`);
    chmodSync(codex, 0o755);
    vi.stubEnv("NIMIS_CODEX", codex);
    vi.stubEnv("KEPT", "yes");
    const transport = processTransport(dir, undefined, undefined, { CARGO_BUILD_JOBS: "3" });
    await vi.waitFor(() => expect(readFileSync(join(dir, "env"), "utf8")).toBe("3 yes\n"));
    await transport.close();
  });

  describe("when something the app server started keeps its output open", () => {
    /** A stand-in for the Codex CLI that runs `script`; what it leaves running is stopped after the test. */
    function start(script: string, hold: (child: ChildProcess) => void = () => {}) {
      const dir = tempDir();
      const binary = join(dir, "codex");
      writeFileSync(binary, `#!/bin/sh\ncd '${dir}'\n${script}\n`);
      chmodSync(binary, 0o755);
      let pid!: number;
      const transport = processTransport(dir, (child) => {
        pid = child.pid!;
        hold(child as ChildProcess);
      }, { binary, args: [] });
      onTestFinished(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // It left nothing running.
        }
      });
      const lines: string[] = [];
      transport.onLine((line) => lines.push(line));
      return { dir, transport, lines, closed: new Promise<Error | null>((resolve) => transport.onClose(resolve)) };
    }

    it("reports a crash without waiting for that, after everything the app server wrote", async () => {
      const { lines, closed } = start("sleep 60 & echo '{\"last\":1}'; echo 'the reason' >&2; exit 3", readAfterExit);
      const error = await closed.finally(() => lines.push("closed"));
      expect(error?.message).toBe("Codex's app server exited (code 3): the reason");
      expect(lines).toEqual(['{"last":1}', "closed"]);
    });

    it("passes on nothing written after that", async () => {
      const { dir, lines, closed } = start("(trap '' PIPE; while [ ! -e go ]; do sleep 0.05; done; echo late 2>/dev/null; touch written) & exit 3");
      await closed;
      writeFileSync(join(dir, "go"), "");
      await vi.waitFor(() => expect(existsSync(join(dir, "written"))).toBe(true), 10_000);
      expect(lines).toEqual([]);
    });

    it("closes without waiting for that", async () => {
      const { transport, lines, closed } = start("sleep 60 & echo started; cat > /dev/null");
      await vi.waitFor(() => expect(lines).toEqual(["started"]), 10_000);
      await transport.close();
      expect(await closed).toBeNull();
    });
  });
});
