import { describe, expect, it } from "vitest";
import { localUrls } from "./localUrls";

describe("localUrls", () => {
  it("recognizes coloured output, keeps routes and deduplicates normalized URLs", () => {
    expect(localUrls("Local: http://LOCALHOST:\x1b[1m5173\x1b[0m/\nhttp://localhost:5173 (https://[::1]:8443/app?q=1#tab) http://127.0.0.1:3000")).toEqual([
      "http://localhost:5173/",
      "https://[::1]:8443/app?q=1#tab",
      "http://127.0.0.1:3000/",
    ]);
  });

  it("ignores other hosts, credentials, ambiguous addresses and invalid ports", () => {
    expect(localUrls([
      "http://localhost.example:123", "http://localhost:123@evil.example", "http://user@localhost:123",
      "http://127.1:123", "https://0.0.0.0:123", "http://192.168.1.1:123", "http://[::]:123",
      "ftp://localhost:123", "localhost:123", "https://example.com/?next=http://localhost:123",
      "http://localhost", "http://localhost:0", "http://localhost:65536", "http://localhost:80abc",
    ].join("\n"))).toEqual([]);
  });

  it("keeps punctuation in paths and removes a surrounding pair of parentheses", () => {
    expect(localUrls("http://localhost:5173/docs/foo(bar) (http://localhost:3000/a(b))")).toEqual([
      "http://localhost:5173/docs/foo(bar)",
      "http://localhost:3000/a(b)",
    ]);
  });

  it("does not turn a truncated token into a different URL", () => {
    const prefix = "http://localhost:3000";
    expect(localUrls(prefix, true)).toEqual([]);
    expect(localUrls(prefix, false)).toEqual([prefix + "/"]);
  });

  it("bounds the number of buttons per command", () => {
    expect(localUrls("http://localhost:1 http://localhost:2 http://localhost:3 http://localhost:4")).toHaveLength(3);
  });
});
