import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DASHBOARD_LIMITS, type ReadyNote } from "@shared/dashboard";
import type { PrStatus, Thread, ThreadLink } from "@shared/types";
import { AlreadyShown, UNREACHABLE } from "../errors";
import { PrDescription } from "./Description";
import type { ReviewPr } from "./model";
import { reviewTarget } from "@shared/dashboardReview";
import { reconciled, submissions } from "./submissions";
import { shipAction } from "./Ship";
import { deliveries, hasUnsentReply } from "./keep";
import { Reply, replyFailure } from "./Reply";

// Static markup can't be clicked and runs no effects, so state lives here between renders and buttons are kept by label.
const state = vi.hoisted(() => ({ slots: [] as unknown[], next: 0, kept: new Map<string, unknown>(), effects: [] as { run: () => unknown; deps: string }[] }));
vi.mock("react", async original => ({ ...await original<object>(), useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(), useState: (initial: unknown) => {
  const at = state.next++;
  if (!(at in state.slots)) state.slots[at] = typeof initial === "function" ? initial() : initial;
  return [state.slots[at], (value: unknown) => { state.slots[at] = typeof value === "function" ? value(state.slots[at]) : value; }];
}, useEffect: (run: () => unknown, deps: unknown[]) => { state.effects.push({ run, deps: JSON.stringify(deps) }); } }));
vi.mock("./keep", async original => ({ ...await original<object>(), hasKeptDraft: (key: string) => state.kept.has(key), useKeptDraft: (keys: string[], initial: unknown) => {
  const key = keys.find(k => state.kept.has(k)) ?? keys[0];
  if (!state.kept.has(key)) state.kept.set(key, initial);
  return [state.kept.get(key), (value: unknown) => keys.forEach(k => state.kept.set(k, value))];
} }));
vi.mock("./parts", () => ({ JustOpened: ({ children }: { children: ReactNode }) => children, Section: ({ title, children }: { title: string; children: ReactNode }) => createElement("section", null, title, children) }));
const { toast } = vi.hoisted(() => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("sonner", () => ({ toast }));
const buttons = new Map<string, () => void>();
vi.mock("@/components/ui/button", () => ({ Button: ({ ref, children, onClick, disabled, "aria-label": name }: { ref?: { current: unknown }; children: ReactNode; onClick?: () => void; disabled?: boolean; "aria-label"?: string }) => {
  if (ref) ref.current = {};
  const label = name ?? [children].flat(9).join("");
  if (onClick && !disabled) buttons.set(label, onClick);
  return createElement("button", { disabled }, label);
} }));

// Expose the portal contents and exercise the trigger separately from confirmation.
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children, open, onOpenChange }: { children: ReactNode[]; open: boolean; onOpenChange: (open: boolean) => void }) => {
    buttons.set("preview", () => onOpenChange(true));
    return open ? children : children[0];
  },
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: ({ children, "aria-labelledby": label }: { children: ReactNode; "aria-labelledby": string }) =>
    createElement("div", { role: "dialog", "aria-labelledby": label }, children),
}));

const fields: ((text: string) => void)[] = [];
vi.mock("@/components/ui/textarea", () => ({ Textarea: ({ placeholder, onChange }: { placeholder: string; onChange: (e: object) => void }) => {
  fields.push((value) => onChange({ target: { value } }));
  return createElement("textarea", { placeholder });
} }));

const api = { dashboardReply: vi.fn(async (_id: string, _input: object) => "queued"),
  dashboardDescription: vi.fn(async () => ({ body: "", checkedAt: 0 })) };
const draw = (element: ReactNode) => {
  state.next = 0;
  state.effects = [];
  buttons.clear();
  return renderToStaticMarkup(element);
};
beforeEach(() => vi.stubGlobal("window", { nimis: api }));
afterEach(() => {
  deliveries.clear();
  reconciled(submissions());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  state.slots = [];
  state.kept.clear();
});

const sha = (n: number) => String(n).repeat(40);
function reviewPr(n: number, more: { pr?: Partial<PrStatus>; thread?: Partial<Thread>; item?: Partial<ReviewPr> } = {}): ReviewPr {
  const link = { ref: `acme/web#${n}`, kind: "github-pr", role: "implementing", state: "open", title: `Change ${n}`,
    pr: { head: sha(n), below: n > 1 ? n - 1 : null, review: "approved", checks: "passing", running: 0, unresolved: 0, failed: [], conflicts: false,
      target: { repo: "acme/web", branch: `fix-${n}`, base: n > 1 ? `fix-${n - 1}` : "main", baseHead: sha(n - 1) }, ...more.pr } } as unknown as ThreadLink;
  const note = { id: `note-${n}`, revision: 1, updatedAt: 1, body: { kind: "ready" } } as unknown as ReadyNote;
  return { kind: "pr", id: `pr-${n}`, link, note, holdsUp: 0, basedOn: n > 1 ? `acme/web#${n - 1}` : null, since: 1, blocker: null,
    thread: { id: `t${n}`, title: `Worker ${n}`, status: "idle", permissionMode: "auto", links: [link], ...more.thread }, ...more.item } as unknown as ReviewPr;
}
/** The field, as `show()` last drew it. */
const field = (props: Partial<Parameters<typeof Reply>[0]> = {}) => {
  const { thread } = reviewPr(1);
  return draw(createElement(Reply, { thread, target: { threadId: "t1", ref: "acme/web#1", revision: "one" }, placeholder: "Ship it…", ...props }));
};
const draft = () => [...state.kept.values()].at(-1) as { revision: string; text: string };
const type = (text: string) => { const [key, value] = [...state.kept].at(-1)!; state.kept.set(key, { ...value as object, text }); };
const target = (revision: string) => ({ threadId: "t1", ref: "acme/web#1", revision });

it("sends a reply at once, and asks once more only if the PR changed while it was written", async () => {
  expect(field()).toContain("Ship it…");
  expect(buttons.size).toBe(0);
  type("Why this way?");
  field();
  buttons.get("Send")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added to the agent’s queue."));
  expect(draft().text).toBe("");
  type("Ship it");
  expect(field({ target: target("two") })).toContain("This changed since you opened it.");
  expect([...buttons.keys()]).toEqual(["Send anyway"]);
  api.dashboardReply.mockRejectedValueOnce(new Error("Offline."));
  buttons.get("Send anyway")!();
  await vi.waitFor(() => expect(field({ target: target("two") })).toContain("Not sent. Offline."));
  expect(draft().text).toBe("Ship it");
  api.dashboardReply.mockRejectedValueOnce(new Error(UNREACHABLE));
  buttons.get("Send")!();
  await vi.waitFor(() => expect(field({ target: target("two") })).toContain("It may not have been sent."));
  expect(api.dashboardReply.mock.calls).toEqual([
    ["t1", { target: target("one"), text: "Why this way?" }],
    ["t1", { target: target("two"), text: "Ship it", written: true }],
    ["t1", { target: target("two"), text: "Ship it", written: true }],
  ]);
});

it("asks about a PR that changed after it was opened, but not a thread's version, which moves by itself", () => {
  field();
  field({ target: target("two") });
  fields.at(-1)!("Ship it");
  expect(field({ target: target("two") })).toContain("This changed since you opened it.");
  fields.at(-1)!("Ship it now");
  expect(field({ target: target("two") })).toContain("This changed since you opened it.");
  state.kept.clear();
  field({ target: { version: "1" } });
  field({ target: { version: "2" } });
  fields.at(-1)!("Retry");
  expect(draft().text).toBe("Retry");
  expect(field({ target: { version: "2" } })).not.toContain("This changed");
  expect(field({ target: { version: "3" } })).toContain("This changed");
});

it("sends an agent's choice with one tap, but not over a draft", async () => {
  const result = { target: { outcome: "o", revision: 2 }, choices: ["Add CSV"] };
  field(result);
  buttons.get("Add CSV")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added to the agent’s queue."));
  expect(api.dashboardReply.mock.calls).toEqual([["t1", { target: result.target, text: "", choice: "Add CSV" }]]);
  field(result);
  type("Something else");
  field(result);
  expect([...buttons.keys()]).toEqual(["Send"]);
});

it("says when it waits in a paused queue", async () => {
  field();
  type("Fix it");
  field();
  api.dashboardReply.mockResolvedValueOnce("paused");
  buttons.get("Send")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("which is paused until you resume it in the thread")));
});

it("sends which PR of a stack is open", async () => {
  const stack = { target: { stack: [target("one")] }, viewing: "acme/web#1" };
  field(stack);
  type("Rename it");
  field(stack);
  buttons.get("Send")!();
  await vi.waitFor(() => expect(submissions()[0]?.status).toBe("queued"));
  expect(api.dashboardReply).toHaveBeenCalledWith("t1", { target: stack.target, text: "Rename it", viewing: "acme/web#1" });
});

it("keeps a draft about a stack with the rest once its bottom PR merged, or another thread leads it", async () => {
  const { useKeptDraft } = await vi.importActual<typeof import("./keep")>("./keep");
  const empty = { text: "" };
  /** What a field that opens on these finds, and how it writes. */
  const open = (...keys: string[]) => { state.next = 0; state.slots = []; return useKeptDraft(keys, empty); };
  open("#1", "#2", "#3")[1]({ text: "Wait for" });
  open("#1", "#2", "#3")[1]({ text: "Wait for CI" });
  expect(hasUnsentReply()).toBe(true);
  expect(open("#2", "#3")[0].text).toBe("Wait for CI");
  expect(open("#4")[0]).toBe(empty);
  // "Send anyway" confirms it and clears it once it's sent, both from the same drawing.
  const [, write] = open("#2", "#3");
  write({ text: "Ship it" });
  write({ text: "" });
  expect(["#1", "#2", "#3"].map((key) => open(key)[0].text)).toEqual(["", "", ""]);
  open("#1", "#2", "#3")[1]({ text: "Wait for CI" });
  // Sent, or cleared, it's gone everywhere.
  open("#2", "#3")[1]({ text: "" });
  expect(hasUnsentReply()).toBe(false);
  expect(["#1", "#2", "#3"].map((key) => open(key)[0].text)).toEqual(["", "", ""]);
});

it("says what it sent in a message when its row is about to go", async () => {
  field();
  type("Fix it");
  field();
  buttons.get("Send")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added to the agent’s queue."));
  expect(field()).not.toContain("Added to");
});

it("keeps a draft that's too long, and says why when a thread can't take a reply", () => {
  field();
  type("a".repeat(DASHBOARD_LIMITS.answer + 1));
  expect(field()).toContain("Shorten this by 1 character to send it.");
  expect(buttons.size).toBe(0);
  expect(field({ thread: { ...reviewPr(1).thread, workspace: "worktree", worktreePath: null } as Thread })).toMatch(/^<p[^>]*>No worktree to run in/);
});

it("loads a description when opened, and keeps the saved copy while it checks or fails", async () => {
  const target = { threadId: "t1", ref: "acme/web#1", revision: "one" };
  const show = (empty?: string) => draw(createElement(PrDescription, { target, auto: false, empty }));
  /** Runs the effect as React would: on mount, and once what it depends on changed. */
  let ran = "";
  const settle = () => { const [effect] = state.effects; if (effect.deps !== ran) { ran = effect.deps; effect.run(); } };
  api.dashboardDescription.mockResolvedValueOnce({ body: "**Faster** start", checkedAt: Date.now() });
  expect(show()).toContain("Loading…");
  settle();
  await vi.waitFor(() => expect(show()).toContain("<strong>Faster</strong>"));
  expect(api.dashboardDescription).toHaveBeenLastCalledWith(target);
  expect(show()).not.toMatch(/Loading|Try again/);
  /** Closes and opens it. */
  const reopen = () => { state.slots = []; ran = ""; };
  api.dashboardDescription.mockRejectedValueOnce(new Error("offline"));
  reopen();
  expect(show()).toContain("<strong>Faster</strong>");
  settle();
  await vi.waitFor(() => expect(show()).toMatch(/Couldn’t check for changes\. This is from .*Faster/s));
  buttons.get("Try again")!();
  show();
  settle();
  await vi.waitFor(() => expect(show()).toContain("No description."));
  reopen();
  expect(show()).toContain("No description.");
  // What its agent wrote stands in for one that's missing or can't be loaded.
  expect(show("Changed: it.")).toContain("Changed: it.");
  reopen();
  target.revision = "two";
  api.dashboardDescription.mockRejectedValueOnce(new Error("offline"));
  expect(show("Changed: it.")).not.toContain("Changed: it.");
  settle();
  await vi.waitFor(() => expect(show("Changed: it.")).toMatch(/Couldn’t load the description\..*Changed: it\./s));
});

it("warns about uncertain linked delivery and never resends or falls back locally", async () => {
  const delivered: string[] = [];
  const paired = { trust: "link", device: "Studio", send: async (text: string) => {
    delivered.push(text);
    throw Error("Connection closed");
  } };
  field({ paired });
  type("Ship it");
  field({ paired });
  buttons.get("Send")!();
  state.slots = [];
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Delivery unconfirmed. Check Studio before trying again."));
  await vi.waitFor(() => expect(field({ paired })).toContain("Delivery unconfirmed. Check Studio before trying again."));
  expect(delivered).toEqual(["Ship it"]);
  expect(api.dashboardReply).not.toHaveBeenCalled();
  expect(draft().text).toBe("Ship it");
});

it("keeps selected member drafts separate if a linked member disappears and returns", () => {
  const a = target("a");
  const b = { ...target("b"), ref: "acme/web#2" };
  field({ member: true, target: a });
  type("Question A");
  field({ member: true, target: b });
  type("Question B");
  field({ target: { stack: [a, b] } });
  expect(buttons.has("Send anyway")).toBe(false);
  expect(buttons.has("Send")).toBe(false);
  type("Ship both");
  expect(field({ target: a })).not.toContain("Send anyway");
  expect(buttons.has("Send")).toBe(true);
  for (const item of [a, b]) {
    field({ member: true, target: item });
    expect(buttons.has("Send")).toBe(true);
    expect(buttons.has("Send anyway")).toBe(false);
  }
});

it("follows a slow paired send when the row closes and reopens", async () => {
  let resolve!: (value: "sent") => void;
  const promise = new Promise<"sent">(done => { resolve = done; });
  const paired = { trust: "slow", device: "Studio", send: vi.fn(() => promise) };
  field({ paired });
  fields.at(-1)!("Check this");
  expect(hasUnsentReply()).toBe(true);
  field({ paired });
  buttons.get("Send")!();
  state.slots = [];
  field({ paired });
  buttons.get("Send")!();
  expect(paired.send).toHaveBeenCalledTimes(1);
  expect(hasUnsentReply()).toBe(true);
  resolve("sent");
  await vi.waitFor(() => expect(field({ paired })).toContain("Sent: “Check this”"));
  expect(buttons.has("Send")).toBe(false);
  expect(hasUnsentReply()).toBe(false);
  state.slots = [];
  state.kept.clear();
  const reopened = { paired, target: target("new mark") };
  expect(field(reopened)).not.toContain("Sent:");
  fields.at(-1)!("New question");
  expect(field(reopened)).not.toContain("Send anyway");
  expect(buttons.has("Send")).toBe(true);
});

it("sends the corrected review from a fresh stack preview", async () => {
  const prs = [reviewPr(1), reviewPr(2)].map(pr => ({ ...pr, afterEdit: "correction" }));
  const show = () => draw(createElement("div", null, shipAction(prs, [], "acme/web#2")));
  show();
  buttons.get("preview")!();
  show();
  api.dashboardReply.mockResolvedValueOnce("sent");
  buttons.get("Send “Ship the stack”")!();
  await vi.waitFor(() => expect(api.dashboardReply).toHaveBeenCalledWith(prs[0].thread.id, {
    target: { stack: prs.map(p => reviewTarget(p.thread.id, p.link, "correction")) }, text: "Ship the stack", viewing: "acme/web#2",
  }));
});

it("previews every commit, cancels, then sends just one stack reply to the bottom worker without touching the draft", async () => {
  const prs = [reviewPr(1), reviewPr(2)];
  const stack = prs.map(p => reviewTarget(p.thread.id, p.link));
  const show = () => draw(createElement("div", null, shipAction(prs, [], "acme/web#2", ["#3"]), createElement(Reply, { thread: prs[0].thread, target: { stack }, placeholder: "Ask" })));
  show();
  type("Wait for the report");
  buttons.get("preview")!();
  const preview = show();
  expect(preview).toMatch(/role="dialog" aria-labelledby="([^"]+)".*<p id="\1"[^>]*>Ask the agent to merge these 2 PRs in this order\?/s);
  expect(preview).toMatch(/aria-label="Pull requests in merge order" tabindex="0"[^>]*list-decimal/);
  expect(preview).toMatch(/Change 1.*acme\/web#1 · <code>1111111<\/code>.*Change 2.*acme\/web#2 · <code>2222222<\/code>.*Final destination.*main/s);
  expect(preview).not.toContain("fix-1");
  expect(preview).toContain("After this merges, #3 will need its conflicts fixed.");
  buttons.get("Cancel")!();
  expect(show()).not.toContain("Send “Ship");
  expect(submissions()).toEqual([]);
  expect(api.dashboardReply).not.toHaveBeenCalled();
  buttons.get("preview")!();
  show();
  const send = buttons.get("Send “Ship the stack”")!;
  api.dashboardReply.mockResolvedValueOnce("paused");
  send();
  send();
  const stale = submissions();
  expect(stale).toMatchObject([{ status: "sending", ship: true }]);
  await vi.waitFor(() => expect(submissions()).toMatchObject([{ threadId: "t1", reviews: stack.map(({ ref, revision }) => ({ ref, revision })), status: "paused" }]));
  expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("queued. Check the thread before you resume"));
  reconciled(stale);
  expect(submissions()[0].status).toBe("paused");
  expect(draft().text).toBe("Wait for the report");
  reconciled(submissions());
  expect(submissions()).toEqual([]);
  expect(api.dashboardReply.mock.calls).toEqual([["t1", { target: { stack }, text: "Ship the stack", viewing: "acme/web#2" }]]);
});

it("shows newly compared PRs on the next preview without moving Send or closing the current one", () => {
  const show = (conflicts: string[]) => draw(shipAction([reviewPr(1)], [], undefined, conflicts));
  show([]);
  buttons.get("preview")!();
  const before = show([]);
  expect(before).toContain("Send “Ship it”");
  expect(before).not.toContain("conflict");
  const others = ["#3", "#4", "other/repo#5"];
  expect(show(others)).toBe(before);
  buttons.get("Cancel")!();
  show(others);
  buttons.get("preview")!();
  expect(show(others)).toContain("After this merges, #3, #4, and other/repo#5 will need their conflicts fixed.");
});

it("allows retry on a refusal, distinguishes lost connections, and ties receipts to the commit", async () => {
  const pr = reviewPr(1);
  const show = () => draw(shipAction([pr], []));
  const send = () => {
    show();
    buttons.get("preview")!();
    const preview = show();
    expect(preview).toMatch(/Ask the agent to merge this PR\?.*Change 1.*acme\/web#1 · <code>\d{7}<\/code> → <bdi>main<\/bdi>/s);
    expect(preview).not.toContain("list-decimal");
    buttons.get("Send “Ship it”")!();
  };
  api.dashboardReply.mockRejectedValueOnce(new Error("Review changed."));
  send();
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Not sent. Review changed.")));
  expect(submissions()).toEqual([]);
  api.dashboardReply.mockResolvedValueOnce("sent");
  send();
  await vi.waitFor(() => expect(submissions()[0].status).toBe("sent"));
  expect(api.dashboardReply).toHaveBeenLastCalledWith("t1", { target: reviewTarget("t1", pr.link), text: "Ship it" });
  pr.link.pr!.head = sha(3);
  api.dashboardReply.mockRejectedValueOnce(new Error(UNREACHABLE));
  send();
  await vi.waitFor(() => expect(submissions()).toMatchObject([{ reviews: [{ revision: reviewTarget("t1", pr.link).revision }], status: "unknown" }]));
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Check the thread"));
});

it("keeps a split stack draft on its remaining member and explains lost receipts", () => {
  const a = { ...target("a"), threadId: "paired/one/t" };
  const b = { ...target("b"), ref: "acme/web#2", threadId: "paired/two/t" };
  field({ target: { stack: [a, b] } });
  fields.at(-1)!("Wait for tests");
  state.slots = [];
  expect(field({ target: b })).toContain("This changed since you opened it.");
  expect(replyFailure(new AlreadyShown("unknown"))).toContain("Delivery unconfirmed");
});

it.each([1, 2])("identifies both owners before confirming a split stack with linked PR %i", linked => {
  const prs = [1, 2].map(n => reviewPr(n, n === linked ? { thread: { id: "paired/one/t" } } : {}));
  const show = () => draw(shipAction(prs, []));
  show();
  buttons.get("preview")!();
  const preview = show();
  expect(preview).toContain("Send to acme/web#1 on <bdi>" + (linked === 1 ? "the linked computer" : "this computer"));
  expect(preview).toContain("the linked computer · acme/web#" + linked);
  expect(preview).toContain("This computer · acme/web#" + (3 - linked));
  buttons.get("Cancel")!();
  expect(show()).not.toContain("Send “Ship");
  expect(api.dashboardReply).not.toHaveBeenCalled();
});
