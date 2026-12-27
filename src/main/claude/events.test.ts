import { describe, expect, it } from "vitest";
import { claudeEvents, claudeRecord, liveClaudeEvents, rateLimitWindows } from "./events";

// claudeRecord is how the live session's messages are stored, and how the migration rewrote messages
// stored before nimis had its own events, so these pin both.

describe("claudeRecord", () => {
  it("keeps an assistant message's text, thinking and tool calls, where it is in its session, and its context's size", () => {
    expect(
      claudeRecord({
        type: "assistant",
        uuid: "a1",
        session_id: "s",
        parent_tool_use_id: null,
        message: {
          content: [
            { type: "thinking", thinking: "hm" },
            { type: "text", text: "Looking." },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
          ],
          usage: { input_tokens: 3, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20 },
        },
      }),
    ).toEqual({
      kind: "reply",
      id: "a1",
      sessionId: "s",
      blocks: [
        { type: "reasoning", text: "hm" },
        { type: "text", text: "Looking." },
        { type: "tool", id: "toolu_1", name: "Bash", input: { command: "ls" } },
      ],
      contextTokens: 1023,
    });
  });

  it("marks a sub-agent's traffic, and leaves out the size of a failed request, which sent nothing", () => {
    expect(claudeRecord({ type: "assistant", parent_tool_use_id: "toolu_a", message: { content: [{ type: "text", text: "sub" }] } })).toEqual({
      kind: "reply",
      agent: "toolu_a",
      blocks: [{ type: "text", text: "sub" }],
    });
    const failed = claudeRecord({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "API Error" }], usage: { input_tokens: 5 } } });
    expect(failed).not.toHaveProperty("contextTokens");
    // Nothing to show and nothing sent: not kept.
    expect(claudeRecord({ type: "assistant", message: { content: [] } })).toBeNull();
  });

  it("keeps tool results with their images: a saved file, data that can be shown, and [image] for the rest", () => {
    expect(
      claudeRecord({
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              is_error: false,
              content: [
                { type: "text", text: "shot" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "" }, nimisImage: "a.png" },
                { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
                { type: "image", data: "BBBB", mimeType: "image/svg+xml" },
                // Its data was dropped and never saved.
                { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
              ],
            },
            { type: "tool_result", tool_use_id: "toolu_2", is_error: true, content: "boom" },
          ],
        },
      }),
    ).toEqual({
      kind: "tool-results",
      results: [
        {
          toolId: "toolu_1",
          text: "shot\n[image]\n[image]",
          images: [
            { mediaType: "image/png", file: "a.png" },
            { mediaType: "image/jpeg", data: "AAAA" },
          ],
          isError: false,
        },
        { toolId: "toolu_2", text: "boom", isError: true },
      ],
    });
  });

  it("keeps what was said to a sub-agent, and how its tool call returned", () => {
    expect(
      claudeRecord({
        type: "user",
        parent_tool_use_id: "toolu_a",
        message: { content: [{ type: "text", text: "Review the diff." }] },
      }),
    ).toEqual({ kind: "tool-results", agent: "toolu_a", results: [], texts: ["Review the diff."] });
    const result = (output: unknown) =>
      claudeRecord({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "report" }] }, tool_use_result: output });
    expect(result({ status: "completed", totalTokens: 1234 })).toMatchObject({ results: [{ subagent: { tokens: 1234 } }] });
    expect(result({ status: "async_launched" })).toMatchObject({ results: [{ subagent: { launched: true } }] });
    expect(result(undefined)).toEqual({ kind: "tool-results", results: [{ toolId: "toolu_a", text: "report", isError: false }] });
    // The thread's own messages are stored by nimis, so their echo isn't kept.
    expect(claudeRecord({ type: "user", parent_tool_use_id: null, message: { content: "hello" } })).toBeNull();
  });

  it("turns a result into a turn's end: whether it worked, what it answered and cost", () => {
    expect(
      claudeRecord({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1200,
        num_turns: 3,
        total_cost_usd: 0.5,
        model_usage_since_last_result: { a: { costUSD: 0.1 }, b: { costUSD: 0.05 } },
        user_message_uuids: ["u1"],
      }),
    ).toEqual({ kind: "turn-end", ok: true, durationMs: 1200, turns: 3, sessionCostUsd: 0.5, turnCostUsd: 0.15000000000000002, answers: ["u1"] });
    expect(claudeRecord({ type: "result", subtype: "success", is_error: true, result: "API Error: overloaded", user_message_uuid: "u2" })).toMatchObject({
      ok: false,
      failure: "API error: overloaded",
      answers: ["u2"],
    });
    // An older CLI's result says neither what it answered nor what the turn cost.
    const old = claudeRecord({ type: "result", subtype: "error_during_execution", total_cost_usd: 1 });
    expect(old).toMatchObject({ ok: false, failure: "error during execution", sessionCostUsd: 1 });
    expect(old).not.toHaveProperty("answers");
    expect(old).not.toHaveProperty("turnCostUsd");
  });

  it("turns tasks' lifecycle into task events with nimis's task types", () => {
    expect(
      claudeRecord({ type: "system", subtype: "task_started", task_id: "k", tool_use_id: "toolu_k", task_type: "local_bash", description: "sleep", is_backgrounded: true }),
    ).toEqual({ kind: "task", change: "started", taskId: "k", toolId: "toolu_k", type: "command", description: "sleep", background: true });
    expect(claudeRecord({ type: "system", subtype: "task_started", task_id: "a", task_type: "local_agent", subagent_type: "Explore", prompt: "look", ambient: true })).toMatchObject({
      type: "agent",
      agentType: "Explore",
      prompt: "look",
      ambient: true,
    });
    expect(claudeRecord({ type: "system", subtype: "task_started", task_id: "w", task_type: "remote_agent" })).toMatchObject({ type: "other" });
    expect(claudeRecord({ type: "system", subtype: "task_progress", task_id: "a", usage: { total_tokens: 99 } })).toEqual({ kind: "task", change: "progress", taskId: "a", tokens: 99 });
    expect(claudeRecord({ type: "system", subtype: "task_updated", task_id: "a", patch: { status: "killed" } })).toMatchObject({ change: "updated", status: "stopped" });
    expect(claudeRecord({ type: "system", subtype: "task_updated", task_id: "a", patch: { is_backgrounded: true } })).toMatchObject({ change: "updated", background: true });
    expect(claudeRecord({ type: "system", subtype: "task_notification", task_id: "a", status: "failed", summary: "boom" })).toMatchObject({
      change: "ended",
      status: "failed",
      summary: "boom",
    });
    expect(claudeRecord({ type: "system", subtype: "task_notification", task_id: "a", status: "whatever", reason: "closed" })).toMatchObject({ status: "stopped", reason: "closed" });
  });

  it("displays the provider's local command output", () => {
    expect(claudeRecord({ type: "system", subtype: "local_command_output", content: "context usage" }))
      .toMatchObject({ kind: "reply", blocks: [{ type: "text", text: "context usage" }] });
  });

  it("keeps the session's start and compactions, and nothing else of the system's chatter", () => {
    expect(claudeRecord({ type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" })).toEqual({ kind: "session", sessionId: "s", model: "claude-opus-5-5" });
    expect(claudeRecord({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 150_000, post_tokens: 9000 } })).toEqual({
      kind: "compacted",
      auto: true,
      preTokens: 150_000,
      postTokens: 9000,
    });
    expect(claudeRecord({ type: "system", subtype: "status", status: "compacting" })).toBeNull();
    expect(claudeRecord({ type: "stream_event", event: { type: "message_start" } })).toBeNull();
    expect(claudeRecord("nonsense")).toBeNull();
  });
});

describe("claudeEvents", () => {
  it("marks where the thread's own turn begins, and streams only its text", () => {
    expect(claudeEvents({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } })).toEqual([{ type: "turn-start" }]);
    expect(claudeEvents({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", content_block: { type: "text" } } })).toEqual([
      { type: "stream-start", text: true },
    ]);
    expect(claudeEvents({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", content_block: { type: "tool_use" } } })).toEqual([
      { type: "stream-start", text: false },
    ]);
    expect(claudeEvents({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } } })).toEqual([
      { type: "stream-text", text: "Hi" },
    ]);
    // A sub-agent's stream is its own.
    expect(claudeEvents({ type: "stream_event", parent_tool_use_id: "toolu_a", event: { type: "message_start" } })).toEqual([]);
    const reply = claudeEvents({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Hi" }] } });
    expect(reply.map((e) => e.type)).toEqual(["turn-start", "record"]);
  });

  it("reports plan usage and compacting", () => {
    expect(claudeEvents({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 100 } } } })).toEqual([
      { type: "plan-usage", windows: [{ id: "five_hour", utilization: 0.4, resetsAt: 100_000, status: "allowed" }], complete: true },
    ]);
    expect(claudeEvents({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })).toEqual([]);
    expect(claudeEvents({ type: "system", subtype: "status", status: "compacting" })).toEqual([{ type: "compacting", active: true }]);
    expect(claudeEvents({ type: "system", subtype: "status", status: null })).toEqual([{ type: "compacting", active: false }]);
  });
});

describe("messages an interrupt drops from Claude Code's queue", () => {
  const lifecycle = (command_uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid, state });
  const init = { type: "system", subtype: "init", model: "m", cwd: "", tools: [], mcp_servers: [] };
  const aborted = (...uuids: string[]) => ({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, total_cost_usd: 0, user_message_uuids: uuids });
  /** The answers of each turn-end the messages give. */
  const ends = (messages: object[], ours?: (uuid: string) => boolean) => {
    const events = liveClaudeEvents(ours);
    return messages.flatMap((m) => events(m)).flatMap((e) => (e.type === "record" && e.event.kind === "turn-end" ? [e.event.answers] : []));
  };

  it("are answered by the stopped turn's result, which doesn't name them", () => {
    const turn = [lifecycle("m1", "queued"), lifecycle("m1", "started"), init, lifecycle("m2", "queued")];
    expect(ends([...turn, lifecycle("m2", "cancelled"), aborted("m1"), lifecycle("m1", "cancelled")])).toEqual([["m1", "m2"]]);
    // Before its first output, the turn is known only by the message it began with.
    expect(ends([lifecycle("m1", "queued"), lifecycle("m1", "started"), lifecycle("m2", "queued"), lifecycle("m2", "cancelled"), aborted("m1")])).toEqual([["m1", "m2"]]);
    // A turn the session began by itself has no message of Nimis's to be known by.
    expect(ends([lifecycle("notice", "started"), lifecycle("m2", "queued"), lifecycle("m2", "cancelled"), aborted()], (uuid) => uuid !== "notice")).toEqual([["m2"]]);
    expect(ends([init, lifecycle("m2", "queued"), lifecycle("m2", "cancelled"), aborted()])).toEqual([["m2"]]);
  });

  it("end the turn themselves when none had begun, since no result comes", () => {
    expect(ends([lifecycle("m1", "queued"), lifecycle("m1", "cancelled")])).toEqual([["m1"]]);
    expect(ends([lifecycle("m1", "queued"), lifecycle("m2", "queued"), lifecycle("m1", "cancelled"), lifecycle("m2", "cancelled")])).toEqual([["m1", "m2"]]);
    // The agent never saw it, which a result's messages can't be said of.
    const unstarted = (messages: object[]) => {
      const events = liveClaudeEvents();
      return messages.flatMap((m) => events(m)).flatMap((e) => (e.type === "record" && e.event.kind === "turn-end" ? [e.event.unstarted] : []));
    };
    expect(unstarted([lifecycle("m1", "queued"), lifecycle("m1", "cancelled"), lifecycle("m2", "queued"), init, aborted("m2")])).toEqual([true, undefined]);
    // One Claude Code was still holding is dropped without ever being queued.
    expect(ends([lifecycle("m1", "cancelled")])).toEqual([["m1"]]);
    // The next turn starts afresh.
    expect(ends([lifecycle("m1", "queued"), lifecycle("m1", "cancelled"), lifecycle("m2", "queued"), init, aborted("m2")])).toEqual([["m1"], ["m2"]]);
  });

  it("are marked unread, unless a turn had taken them in", () => {
    const marks = (...messages: object[]) => {
      const events = liveClaudeEvents();
      return messages.flatMap((m) => events(m)).flatMap((e) => (e.type === "record" && e.event.kind === "turn-end" ? [e.event.unread] : []));
    };
    // As Claude Code 2.1.354 reports a Stop: it cancels the one it had read (m2) too, before the result.
    const turn = [lifecycle("m1", "queued"), lifecycle("m1", "started"), init, lifecycle("m2", "queued"), lifecycle("m2", "started"), lifecycle("m3", "queued")];
    expect(marks(...turn, lifecycle("m3", "cancelled"), lifecycle("m2", "cancelled"), aborted("m1", "m2"), lifecycle("m1", "cancelled"))).toEqual([["m3"]]);
    // The result alone is enough to tell.
    expect(marks(init, lifecycle("m2", "queued"), lifecycle("m2", "cancelled"), aborted("m1", "m2"))).toEqual([undefined]);
    // So is having started, if the result doesn't list it.
    expect(marks(...turn, lifecycle("m2", "cancelled"), aborted("m1"))).toEqual([undefined]);
    // Send now leaves m3 queued, for a turn of its own.
    expect(marks(...turn, lifecycle("m2", "cancelled"), aborted("m1", "m2"), lifecycle("m1", "cancelled"), lifecycle("m3", "started"), init, aborted("m3"))).toEqual([undefined, undefined]);
    // Reported after the stopped turn's result, and stopped before any turn began.
    expect(marks(...turn, aborted("m1", "m2"), lifecycle("m3", "cancelled"))).toEqual([undefined, ["m3"]]);
    expect(marks(lifecycle("m1", "queued"), lifecycle("m1", "cancelled"))).toEqual([["m1"]]);
  });

  it("are only the ones Nimis sent", () => {
    expect(ends([lifecycle("notice", "queued"), lifecycle("notice", "cancelled")], (uuid) => uuid === "m1")).toEqual([]);
  });
});

describe("rateLimitWindows", () => {
  it("reads every window a recent CLI lists, or the one an older CLI reports", () => {
    expect(rateLimitWindows({ rateLimitType: "seven_day", utilization: 0.9, resetsAt: 5, status: "allowed_warning" })).toEqual({
      windows: [{ id: "seven_day", utilization: 0.9, resetsAt: 5000, status: "allowed_warning" }],
      complete: false,
    });
    expect(rateLimitWindows({ rateLimitType: "seven_day" })).toBeNull();
    expect(rateLimitWindows(null)).toBeNull();
  });
});

it("passes on a suggested next message, unless it's blank", () => {
  expect(claudeEvents({ type: "prompt_suggestion", suggestion: " run the tests\n", uuid: "u", session_id: "s" })).toEqual([{ type: "prompt-suggestion", text: "run the tests" }]);
  expect(claudeEvents({ type: "prompt_suggestion", suggestion: "  " })).toEqual([]);
});
