import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevServerChips, localPortsReachable } from "./DevServers";

const http = vi.hoisted(() => ({ on: false }));
vi.mock("./httpBridge", () => ({ viaHttp: () => http.on }));

describe("localPortsReachable", () => {
  it("offers the Mac's ports in the desktop app and the loopback sandbox, not over remote access", () => {
    expect(localPortsReachable(false, "")).toBe(true);
    expect(localPortsReachable(true, "127.0.0.1")).toBe(true);
    expect(localPortsReachable(true, "localhost")).toBe(true);
    expect(localPortsReachable(true, "nimis.example.ts.net")).toBe(false);
    expect(localPortsReachable(true, "192.168.1.20")).toBe(false);
  });
});

describe("DevServerChips", () => {
  afterEach(() => {
    http.on = false;
    vi.unstubAllGlobals();
  });
  const render = (ports: number[] | undefined) => renderToStaticMarkup(createElement(DevServerChips, { ports, onOpen: () => {} }));

  it("shows nothing without ports, and a button for each of the first two, summing up the rest", () => {
    vi.stubGlobal("location", { hostname: "" });
    expect(render(undefined)).toBe("");
    expect(render([])).toBe("");
    const html = render([3000, 5173, 6006, 9229]);
    expect(html.match(/<button/g)).toHaveLength(2);
    const text = html.replace(/<!-- -->|<[^>]+>/g, "");
    expect(text).toContain("localhost:3000");
    expect(text).toContain("localhost:5173");
    expect(text).not.toContain("localhost:6006localhost");
    expect(text.endsWith("+2")).toBe(true);
    expect(html).toContain("Also listening: localhost:6006, localhost:9229");
  });

  it("over remote access says the port is on the Mac instead of offering a link", () => {
    http.on = true;
    vi.stubGlobal("location", { hostname: "nimis.example.ts.net" });
    const html = render([5173]);
    expect(html).not.toContain("<button");
    expect(html).toContain("(on the computer running Nimis)");
  });
});
