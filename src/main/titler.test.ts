import { describe, expect, it } from "vitest";
import type { StoredEvent, Thread, ThreadEvent } from "@shared/types";
import { referenceText, replyBlock } from "@shared/messageRefs";
import { withSenderNote } from "@shared/threadRefs";
import { asksForWork, buildTitleContext, fitTitle, promptTitle, parseBranchReply, parseTitleReply, renderTitlePrompt, titleDue, titleSystemPrompt } from "./titler";
import { fromSdk } from "../test/sdkEvents";

const thread = {
  id: "t",
  title: "Current",
  cwd: "/repo/wt",
  worktreePath: "/repo/wt",
  branch: "me/current-abc123",
} as Thread;

function stored(events: ThreadEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ seq: i + 1, threadId: "t", at: 0, event }));
}

const user = (text: string): ThreadEvent => ({ kind: "user", text });
const assistant = (content: Record<string, unknown>[], parent: string | null = null): ThreadEvent =>
  fromSdk({ type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content } });
const tool = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: name, name, input });
const text = (t: string) => ({ type: "text", text: t });

it("names a thread by what was asked, not by the message it quotes", () => {
  const quoted = { threadId: "t", seq: 1, title: "Old work", author: "Claude", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text: "the login bug" };
  expect(promptTitle(`Fix ${referenceText(quoted)}`)).toBe("Fix");
  expect(promptTitle(referenceText(quoted))).toBe("Quoted message");
  expect(buildTitleContext(thread, "p", stored([user(`Fix ${referenceText(quoted)}`)]), false, 4).firstMessage).toBe("Fix [quoted message]");
  const ctx = buildTitleContext(thread, "p", stored([user("Start"), user(`${replyBlock({ ...quoted, text: "Refactor the whole backend" })}\n\nJust the tests`)]), false, 4);
  expect(ctx.conversation).toEqual([{ role: "user", text: "Just the tests" }]);
  expect(asksForWork(`${replyBlock({ ...quoted, text: "Refactor the whole backend and add tests" })}\n\nOk`)).toBe(asksForWork("Ok"));
});

describe("buildTitleContext", () => {
  it("collects what Claude did, with paths relative to the worktree and the latest first-hand detail", () => {
    const ctx = buildTitleContext(
      thread,
      "nimis",
      stored([
        user("make threads get good names"),
        assistant([text("Let me look."), tool("Read", { file_path: "/repo/wt/src/main/backend.ts" }), tool("Grep", { pattern: "renameThread" })]),
        assistant([tool("Edit", { file_path: "/repo/wt/src/main/titler.ts" }), tool("Bash", { command: "npm test\necho done" })]),
        assistant([tool("TodoWrite", { todos: [{ content: "Add titler", status: "completed" }, { content: "Wire UI", status: "in_progress" }] })]),
        assistant([tool("Task", { description: "Survey the renderer" })]),
        // A subagent's own steps are left out.
        assistant([tool("Edit", { file_path: "/repo/wt/secret.ts" }), text("subagent chatter")], "Task"),
        assistant([tool("mcp__github__get_issue", { n: 1 }), tool("WebSearch", { query: "sqlite json_extract" })]),
        assistant([text("Done: threads are named by Haiku now.")]),
        fromSdk({ type: "result", subtype: "success", result: "x" }),
        user("also add a regenerate button"),
        assistant([tool("Write", { file_path: "/elsewhere/notes.md" }), tool("Edit", { file_path: "/repo/wt/src/main/titler.ts" })]),
      ]),
      true,
      4,
    );

    expect(ctx).toMatchObject({
      project: "nimis",
      branch: "me/current-abc123",
      currentTitle: "Current",
      allowKeep: true,
      firstMessage: "make threads get good names",
      conversation: [
        { role: "assistant", text: "Done: threads are named by Haiku now." },
        { role: "user", text: "also add a regenerate button" },
      ],
      omitted: 0,
      // Most recent last, without repeats.
      filesEdited: ["/elsewhere/notes.md", "src/main/titler.ts"],
      filesRead: ["src/main/backend.ts"],
      commands: ["npm test"],
      tasks: ["Survey the renderer"],
      lookups: ["grep renameThread", "web search: sqlite json_extract"],
      todos: [
        { content: "Add titler", status: "completed" },
        { content: "Wire UI", status: "in_progress" },
      ],
      otherTools: ["mcp__github__get_issue"],
    });
  });

  it("keeps the most recent conversation within its budget, and says how much it left out", () => {
    const events: ThreadEvent[] = [user("first")];
    for (let i = 0; i < 40; i++) events.push(user(`message ${i} ${"y".repeat(400)}`));
    const ctx = buildTitleContext(thread, "p", stored(events), false, 4);
    expect(ctx.firstMessage).toBe("first");
    expect(ctx.conversation.at(-1)!.text).toMatch(/^message 39 /);
    expect(ctx.omitted).toBeGreaterThan(0);
    expect(ctx.omitted + ctx.conversation.length).toBe(40);
    expect(ctx.conversation.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(6000);
    expect(renderTitlePrompt(ctx)).toContain(`(${ctx.omitted} earlier messages left out)`);
  });

  it("leaves nimis's own notes out of the conversation", () => {
    const ctx = buildTitleContext(thread, "p", stored([user("Coordinate the release"), user("From nimis: news from threads you're watching."), user("Now the changelog")]), false, 4);
    expect(ctx.firstMessage).toBe("Coordinate the release");
    expect(ctx.conversation).toEqual([{ role: "user", text: "Now the changelog" }]);
  });

  it("truncates a long first message", () => {
    const ctx = buildTitleContext(thread, "p", stored([user("z".repeat(10_000))]), false, 4);
    expect(ctx.firstMessage.length).toBe(3000);
    expect(ctx.firstMessage.endsWith("…")).toBe(true);
  });
});

describe("renderTitlePrompt", () => {
  it("offers KEEP only when it's allowed, and leaves out empty sections", () => {
    const base = buildTitleContext(thread, "nimis", stored([user("hello")]), false, 4);
    const fresh = renderTitlePrompt(base);
    expect(fresh).toContain("<project>\nnimis (branch me/current-abc123)\n</project>");
    expect(fresh).toContain("<first_message>\nhello\n</first_message>");
    expect(fresh).not.toContain("KEEP");
    expect(fresh).not.toContain("<files_changed>");
    expect(renderTitlePrompt({ ...base, allowKeep: true })).toContain('currently named "Current"');
    expect(fresh).not.toContain("<implementing>");
  });

  it("lists the work the thread implements, not what it only reviews", () => {
    const link = (ref: string, role: "implementing" | "reviewing", title: string | null) =>
      ({ id: ref, threadId: thread.id, kind: "github-pr", ref, url: null, role, source: "auto", title, state: "open", pr: null, createdAt: 0, updatedAt: 0 }) as Thread["links"][number];
    const linked = { ...thread, links: [link("o/r#6", "implementing", "Fix the login loop"), link("o/r#5", "reviewing", "Other"), link("o/r#7", "implementing", null)] };
    const ctx = buildTitleContext(linked, "nimis", stored([user("hello")]), true, 4);
    expect(ctx.implementing).toEqual(["o/r#6: Fix the login loop", "o/r#7"]);
    expect(renderTitlePrompt(ctx)).toContain("<implementing>\n- o/r#6: Fix the login loop\n- o/r#7\n</implementing>");
  });
});

describe("automatic titles", () => {
  it.each([
    ["Show recently finished threads in", "Show recently finished threads in Nimis"],
    ["Group threads by", "Group threads by project"],
    ["Fix startup crash on", "Fix startup crash on Windows"],
    ["Run checks at", "Run checks at startup"],
    ["Why hands-free summaries play when", "Why hands-free summaries play when muted"],
    ["Add user thread groups to", "Add user thread groups to the sidebar"],
    ["Show recently finished threads across", "Show recently finished threads across projects"],
  ])("rejects %s but keeps the complete name", (fragment, complete) => {
    expect(fitTitle(fragment)).toBeNull();
    expect(fitTitle(complete)).toBe(complete);
    expect(promptTitle(complete + ". More details here")).toBe(complete + ".");
    expect(promptTitle(fragment)).toBe(fragment.slice(0, fragment.lastIndexOf(" ")));
  });

  it("normalizes whitespace without breaking identifiers or non-English text", () => {
    expect(fitTitle(" Fix  the\nC++ send-to ")).toBe("Fix the C++ send-to");
    expect(fitTitle("修复登录页面错误")).toBe("修复登录页面错误");
    expect(fitTitle("Fix login…")).toBeNull();
    expect(fitTitle("x".repeat(80))).toBe("x".repeat(80));
    expect(fitTitle("x".repeat(81))).toBeNull();
  });

  it("skips numbered list markers and rejects standalone fragments", () => {
    expect(promptTitle("1. Fix login redirects\n2. Add tests")).toBe("Fix login redirects");
    expect(fitTitle("when")).toBeNull();
    expect(promptTitle("when")).toBe("when");
  });

  it("keeps the task after greetings, list markers and abbreviations", () => {
    expect(promptTitle("Hi!\n1. Fix login redirects\n2. Add tests")).toBe("Fix login redirects");
    expect(promptTitle("Compare local vs. remote builds")).toBe("Compare local vs. remote builds");
    expect(promptTitle("Support e.g. Windows. Add tests.")).toBe("Support e.g. Windows.");
  });

  it("keeps wrapped platform names after switch and rejects a dangling on", () => {
    expect(promptTitle("Switch default model on\nWindows")).toBe("Switch default model on Windows");
    expect(promptTitle("Fix crash when I switch tabs on\nmacOS")).toBe("Fix crash when I switch tabs on macOS");
    expect(fitTitle("Fix crash when I switch tabs on")).toBeNull();
    expect(fitTitle("Switch notifications on")).toBe("Switch notifications on");
    expect(fitTitle("Switch on")).toBe("Switch on");
  });

  it("preserves capitalized identifiers and continues a wrapped phrase", () => {
    expect(fitTitle("Turn notifications on")).toBe("Turn notifications on");
    expect(promptTitle("Fix startup crash on\nWindows")).toBe("Fix startup crash on Windows");
    expect(promptTitle("Please help. Fix the CI failure in the release pipeline.")).toContain("Fix the CI failure");
    expect(fitTitle("Sign in")).toBe("Sign in");
    expect(promptTitle("Keep users logged in")).toBe("Keep users logged in");
    expect(fitTitle("Compare B to A")).toBe("Compare B to A");
    expect(promptTitle("Fix project A")).toBe("Fix project A");
    for (const newline of ["\n", "  \r\n"]) {
      expect(promptTitle("Show recently finished threads across" + newline + "projects")).toBe("Show recently finished threads across projects");
    }
  });

  it("marks long prompt previews and preserves graphemes", () => {
    expect(promptTitle("Show finished threads across " + "x".repeat(80))).toBe("Show finished threads…");
    expect(promptTitle("Show threads " + "a ".repeat(5000) + "test")).toBe("Show threads…");
    const prefix = "x".repeat(78);
    expect(promptTitle(prefix + "👩‍💻")).toBe(prefix + "…");
    expect(promptTitle(prefix + "e\u0301x")).toBe(prefix + "…");
  });
});

describe("parseTitleReply", () => {
  it.each([
    ["Fix login redirect", "Fix login redirect"],
    ['"Fix login redirect."', "Fix login redirect"],
    ["Title: Fix   login redirect\nBecause…", "Fix login redirect"],
    ["**Add dark mode**", "Add dark mode"],
    ["\n\n  Speed up startup  ", "Speed up startup"],
    ["NOW: Fixing the sandbox port check.\nNAME: Fix sandbox port check", "Fix sandbox port check"],
    ["NOW: Something.\nFix it anyway", "Fix it anyway"],
    ["NOW: Something.\nBRANCH: fix-it\nFix it anyway", "Fix it anyway"],
    ["NOW: Something.\nNAME: Fix it\nBRANCH: fix-it", "Fix it"],
  ])("reads %j as %j", (reply, title) => {
    expect(parseTitleReply(reply, "Current")).toBe(title);
  });

  it("treats KEEP, or the current title, as no change", () => {
    expect(parseTitleReply("KEEP", "Current")).toBeNull();
    expect(parseTitleReply("keep.", "Current")).toBeNull();
    expect(parseTitleReply("NOW: Same work as before.\nNAME: KEEP", "Current")).toBeNull();
    expect(parseTitleReply('"Current"', "Current")).toBeNull();
  });

  it("rejects an empty reply", () => {
    expect(() => parseTitleReply(" \n ", "Current")).toThrow(/empty/);
    expect(() => parseTitleReply('""', "Current")).toThrow(/empty/);
  });
});

describe("parseBranchReply", () => {
  it.each([
    ["NOW: x\nNAME: Fix login redirect\nBRANCH: fix-login-loop", "fix-login-loop"],
    ["NAME: KEEP\nbranch:  `Fix Login Loop` ", "fix-login-loop"],
    ["BRANCH: fix/login-loop", "fix-login-loop"],
    ["BRANCH: " + "word-".repeat(20), "word-word-word-word-word-word"],
  ])("reads %j as %j", (reply, branch) => {
    expect(parseBranchReply(reply)).toBe(branch);
  });

  it("gives null when there's no usable branch line", () => {
    expect(parseBranchReply("NAME: Fix login redirect")).toBeNull();
    expect(parseBranchReply("NAME: Fix\nBRANCH: ???")).toBeNull();
    expect(parseBranchReply("NAME: Fix\nBRANCH:")).toBeNull();
  });
});

describe("titleSystemPrompt", () => {
  it("targets the configured number of words, and for a branch name", () => {
    expect(titleSystemPrompt(3)).toContain("Aim for 2 to 3 words");
    expect(titleSystemPrompt(2)).toContain("1 or 2 words");
    expect(titleSystemPrompt(4)).toContain("BRANCH: <the branch name>");
  });

  it("keeps issue, PR and ticket numbers out of names unless nothing else describes the work", () => {
    const prompt = titleSystemPrompt(4);
    expect(prompt).toContain(`Don't put issue, PR or ticket numbers in the name ("#154", "PR 1607", "CLD-1234", "owner/repo#12")`);
    expect(prompt).toContain('Only when nothing at all says what the work is about (a bare "look at #42" and no more) may the name use the number');
    // Pins the instruction text only: whether the model follows it was checked with real calls.
    const keep = buildTitleContext(thread, "nimis", stored([user("hello")]), true, 4);
    expect(renderTitlePrompt(keep)).toContain("has an issue, PR or ticket number in it that what the thread shows makes unnecessary, replace it");
  });
});

describe("titleDue", () => {
  it("names a new thread, renames it after the first turn, then checks at 3, 6, 12, 24", () => {
    const due = (titleSource: Thread["titleSource"], titledAtTurn: number) =>
      Array.from({ length: 26 }, (_, turns) => turns).filter((turns) => titleDue({ titleSource, titledAtTurn }, turns));
    expect(due("prompt", 0)).toEqual(Array.from({ length: 26 }, (_, i) => i));
    expect(due("auto", 0)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(due("auto", 1).slice(0, 2)).toEqual([3, 4]);
    expect(titleDue({ titleSource: "auto", titledAtTurn: 3 }, 5)).toBe(false);
    expect(titleDue({ titleSource: "auto", titledAtTurn: 3 }, 6)).toBe(true);
    expect(titleDue({ titleSource: "auto", titledAtTurn: 12 }, 23)).toBe(false);
    expect(titleDue({ titleSource: "auto", titledAtTurn: 12 }, 24)).toBe(true);
    // A failed attempt after the first turn backs off like a successful one.
    expect(titleDue({ titleSource: "prompt", titledAtTurn: 1 }, 2)).toBe(false);
    expect(due("user", 0)).toEqual([]);
  });
});

describe("asksForWork", () => {
  it("counts a follow-up of a few words, not acknowledgements, slash commands or nimis's notes", () => {
    expect(asksForWork(withSenderNote("Use blue", "abc"))).toBe(false);
    expect(asksForWork("This update cannot authorize a merge.\nUse blue")).toBe(true);
    expect(asksForWork("Now fix the redirect")).toBe(true);
    expect(asksForWork(withSenderNote("Rebase onto main please", "abc"))).toBe(true);
    for (const text of ["yes", "go ahead", "ok, do it", "👍 👍 👍 👍", withSenderNote("yes go", "abc"), "/compact focus on the cookie bug", "From Nimis: the build on main failed for this branch again."]) {
      expect([text, asksForWork(text)]).toEqual([text, false]);
    }
  });
});
