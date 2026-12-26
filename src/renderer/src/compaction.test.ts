import { describe, expect, it } from "vitest";
import { isCompactCommand, type StoredEvent, type ThreadEvent } from "@shared/types";
import { CACHE_TTL_MS, contextSize, LARGE_CONTEXT_TOKENS, showIdleCompactNotice, staleContext } from "./compaction";
import { fromSdk } from "../../test/sdkEvents";

function stored(...events: [number, ThreadEvent][]): StoredEvent[] {
  return events.map(([at, event], i) => ({ seq: i + 1, threadId: "t", at, event }));
}

const sdk = (message: Record<string, unknown>): ThreadEvent => (fromSdk({ parent_tool_use_id: null, ...message }));
const reply = (input: number, cacheRead: number, cacheWrite: number, parent: string | null = null) =>
  sdk({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 50 } },
  });
const boundary = (pre: number, post?: number) => sdk({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: pre, ...(post === undefined ? {} : { post_tokens: post }) } });

describe("showIdleCompactNotice", () => {
  it("does not suggest paid compaction before a possible Codex tool handoff", () => {
    expect(showIdleCompactNotice("codex", true, false)).toBe(false);
    expect(showIdleCompactNotice("codex", false, false)).toBe(false);
  });

  it("only suggests compacting the assistant when rotation is explicitly off", () => {
    expect(showIdleCompactNotice("claude", true, undefined)).toBe(false);
    expect(showIdleCompactNotice("claude", true, true)).toBe(false);
    expect(showIdleCompactNotice("claude", true, false)).toBe(true);
  });

  it("keeps worker suggestions independent of assistant rotation", () => {
    expect(showIdleCompactNotice("claude", false, true)).toBe(true);
    expect(showIdleCompactNotice("claude", false, false)).toBe(true);
  });
});

describe("contextSize", () => {
  it("drops the old context estimate after a tool handoff", () => {
    const session = { kind: "session" as const, sessionId: "new", model: null, toolsRefreshed: true };
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, session]))).toEqual({ tokens: null, lastRequestAt: null });
  });

  it("drops it after an automatic handoff to a fresh session too", () => {
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, { kind: "handoff", percent: 75 }]))).toEqual({ tokens: null, lastRequestAt: null });
  });

  it("drops it when the thread moves to another provider", () => {
    const moved = { kind: "provider-switched" as const, from: { provider: "claude" as const, model: null }, provider: "codex" as const, model: null };
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, moved]))).toEqual({ tokens: null, lastRequestAt: null });
  });

  it("is the earlier turn's again after a rollback to it", () => {
    const back = { kind: "rolled-back" as const, to: 1, prompt: null };
    expect(contextSize(stored([10, reply(2, 1000, 0)], [20, reply(2, 150_000, 0)], [30, back]))).toEqual({ tokens: 1002, lastRequestAt: 10 });
  });

  it("is unknown before the session has made a request", () => {
    expect(contextSize(stored([1, { kind: "user", text: "hi" }]))).toEqual({ tokens: null, lastRequestAt: null });
  });

  it("counts everything the last request sent, cached or not", () => {
    expect(contextSize(stored([10, reply(2, 1000, 500)], [20, reply(3, 1500, 200)]))).toEqual({ tokens: 1703, lastRequestAt: 20 });
  });

  it("leaves out sub-agents' requests, whose contexts are their own", () => {
    expect(contextSize(stored([10, reply(2, 120_000, 0)], [20, reply(1, 5000, 0, "toolu_agent")]))).toEqual({ tokens: 120_002, lastRequestAt: 10 });
  });

  it("takes a compaction's summary as the context, until the next request", () => {
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, boundary(150_002, 12_000)]))).toEqual({ tokens: 12_000, lastRequestAt: 20 });
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, boundary(150_002, 12_000)], [30, reply(1, 0, 13_000)]))).toEqual({ tokens: 13_001, lastRequestAt: 30 });
  });

  it("skips the message Claude Code makes up when a request fails, which sent nothing", () => {
    // Usage on it isn't to be trusted: the error alone says it sent nothing.
    const failed = sdk({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "API Error" }], usage: { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    const zero = reply(0, 0, 0);
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, failed], [30, zero]))).toEqual({ tokens: 150_002, lastRequestAt: 10 });
  });

  it("leaves out a sub-agent's compaction", () => {
    const subagent = sdk({ type: "system", subtype: "compact_boundary", parent_tool_use_id: "toolu_agent", compact_metadata: { trigger: "auto", pre_tokens: 1, post_tokens: 1 } });
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, subagent]))).toEqual({ tokens: 150_002, lastRequestAt: 10 });
  });

  it("doesn't guess the size after a compaction that didn't say what it left", () => {
    expect(contextSize(stored([10, reply(2, 150_000, 0)], [20, boundary(150_002)])).tokens).toBeNull();
  });
});

describe("staleContext", () => {
  const big = { tokens: LARGE_CONTEXT_TOKENS, lastRequestAt: 0 };

  it("suggests compacting a large context once its cache has expired", () => {
    expect(staleContext(big, CACHE_TTL_MS)).toEqual({ tokens: LARGE_CONTEXT_TOKENS, idleMs: CACHE_TTL_MS });
  });

  it("stays away once turned down, until a later request goes stale too", () => {
    expect(staleContext(big, CACHE_TTL_MS, 0)).toBeNull();
    expect(staleContext({ ...big, lastRequestAt: 5 }, 5 + CACHE_TTL_MS, 0)).toEqual({ tokens: LARGE_CONTEXT_TOKENS, idleMs: CACHE_TTL_MS });
  });

  it("doesn't while the cache is still warm", () => {
    expect(staleContext(big, CACHE_TTL_MS - 1)).toBeNull();
  });

  it("doesn't for a small context, which is cheap to re-read", () => {
    expect(staleContext({ tokens: LARGE_CONTEXT_TOKENS - 1, lastRequestAt: 0 }, 10 * CACHE_TTL_MS)).toBeNull();
  });

  it("doesn't when the size isn't known", () => {
    expect(staleContext({ tokens: null, lastRequestAt: 0 }, 10 * CACHE_TTL_MS)).toBeNull();
    expect(staleContext({ tokens: null, lastRequestAt: null }, 10 * CACHE_TTL_MS)).toBeNull();
  });
});

describe("isCompactCommand", () => {
  it("takes /compact with or without instructions, and nothing else", () => {
    expect(["/compact", " /compact ", "/compact keep the test plan", "/compact\nfocus on the API"].every(isCompactCommand)).toBe(true);
    expect(["/compaction", "please /compact", "compact", "", null].some(isCompactCommand)).toBe(false);
  });
});
