import { createServer } from "node:net";
import { mkdtempSync, openSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lsofMissing, parseProcNetTcp, procListeningPorts, procOpeners } from "./procFs";

const TABLE = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0
   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 100 0 0 10 0
   2: 0201A8C0:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 100 0 0 10 0
   3: 0100007F:1F92 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 444 1 0 100 0 0 10 0
`;

describe("/proc/net/tcp", () => {
  it("keeps loopback and wildcard listeners, not LAN addresses or connections", () => {
    expect(parseProcNetTcp(TABLE)).toEqual(new Map([["111", 8080], ["222", 3000]]));
    const v6 = `header
   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 100 0 0 10 0
`;
    expect(parseProcNetTcp(v6)).toEqual(new Map([["555", 8080]]));
  });

  it("only stands in for a missing lsof on Linux", () => {
    expect(lsofMissing(Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" }))).toBe(process.platform === "linux");
    expect(lsofMissing(Object.assign(new Error("exit 1"), { code: 1 }))).toBe(false);
    expect(lsofMissing(null)).toBe(false);
  });
});

describe.runIf(process.platform === "linux")("reading /proc", () => {
  it("finds this process holding a file open", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-proc-"));
    const file = join(dir, "nimis.db");
    const fd = openSync(file, "w");
    try {
      expect(procOpeners(file)).toEqual([process.pid]);
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true });
    }
  });

  it("finds a real server's port", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      expect(procListeningPorts([process.pid, 1]).get(process.pid)).toContain(port);
    } finally {
      server.close();
    }
  });
});
