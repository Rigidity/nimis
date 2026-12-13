import { describe, expect, it, vi } from "vitest";
import { normalizeNtfyTopic, sendNtfy } from "./ntfy";

describe("ntfy topics", () => {
  it("take a full address or a bare topic name, which is on ntfy.sh", () => {
    expect(normalizeNtfyTopic("  ")).toBe("");
    expect(normalizeNtfyTopic("my-topic_1")).toBe("https://ntfy.sh/my-topic_1");
    expect(normalizeNtfyTopic("https://ntfy.example.com/alerts/")).toBe("https://ntfy.example.com/alerts");
    expect(normalizeNtfyTopic("http://mac.tailnet.ts.net:8080/ntfy/jarvis")).toBe("http://mac.tailnet.ts.net:8080/ntfy/jarvis");
    for (const bad of ["https://ntfy.sh/", "ftp://ntfy.sh/a", "https://ntfy.sh/a?x=1", "two words", "https://ntfy.sh/a b", "https://phil:pw@ntfy.example.com/a"]) expect(normalizeNtfyTopic(bad)).toBeNull();
  });
});

describe("sending to ntfy", () => {
  it("publishes JSON to the server's root, naming the topic, with the token if there is one", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    await sendNtfy("https://ntfy.example.com/sub/alerts", " tk_1 ", { title: "Done ✅", message: "The parser is fixed.", priority: "high" }, fetch);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ntfy.example.com/sub/");
    expect(init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer tk_1" });
    expect(JSON.parse(String(init.body))).toEqual({ topic: "alerts", title: "Done ✅", message: "The parser is fixed.", priority: 4 });

    await sendNtfy("https://ntfy.sh/alerts", "", { message: "Hi" }, fetch);
    const [root, plain] = fetch.mock.calls[1] as unknown as [string, RequestInit];
    expect(root).toBe("https://ntfy.sh/");
    expect(plain.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(plain.body))).toEqual({ topic: "alerts", message: "Hi", priority: 3 });
  });

  it("won't send a token that can't go in a header, and doesn't repeat it", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    const error = await sendNtfy("https://ntfy.sh/a", "tk_se\ncret", { message: "x" }, fetch).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("cret");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says why when ntfy refuses it or can't be reached", async () => {
    const refused = vi.fn(async () => new Response("forbidden", { status: 403 }));
    await expect(sendNtfy("https://ntfy.sh/a", "", { message: "x" }, refused)).rejects.toThrow("ntfy didn't take the notification (HTTP 403): forbidden");
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(sendNtfy("https://ntfy.sh/a", "", { message: "x" }, down)).rejects.toThrow("Couldn't reach ntfy at https://ntfy.sh: ECONNREFUSED");
  });
});
