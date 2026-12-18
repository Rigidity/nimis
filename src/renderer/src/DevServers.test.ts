import { describe, expect, it } from "vitest";
import { localPortsReachable } from "./DevServers";

describe("localPortsReachable", () => {
  it("offers the Mac's ports in the desktop app and the loopback sandbox, not over remote access", () => {
    expect(localPortsReachable(false, "")).toBe(true);
    expect(localPortsReachable(true, "127.0.0.1")).toBe(true);
    expect(localPortsReachable(true, "localhost")).toBe(true);
    expect(localPortsReachable(true, "nimis.example.ts.net")).toBe(false);
    expect(localPortsReachable(true, "192.168.1.20")).toBe(false);
  });
});
