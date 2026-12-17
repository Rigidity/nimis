import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../../test/helpers";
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
});

it("rejects script launchers before starting an isolated Codex session", () => {
  const dir = tempDir();
  const script = join(dir, "codex");
  writeFileSync(script, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("NIMIS_CODEX", script);
  expect(() => processTransport(dir, undefined, { directBinary: true, args: [], env: {} })).toThrow("native Codex");
});
