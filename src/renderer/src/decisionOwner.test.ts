import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Owner, useDecisionOwner, useLocked } from "./decisionOwner";

const nimis = { desktop: vi.fn(async () => ({})), resolveApproval: vi.fn(async () => {}), answerQuestion: vi.fn(async () => {}) };
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", { nimis });
});

/** What a decision in the page of a thread goes through, with that thread's owner. */
function under(owner: Parameters<typeof Owner.Provider>[0]["value"]) {
  let found!: ReturnType<typeof useDecisionOwner> & { off: boolean };
  const Page = () => ((found = { ...useDecisionOwner(), off: useLocked() }), null);
  renderToStaticMarkup(createElement(Owner.Provider, { value: owner }, createElement(Page)));
  return found;
}
const studio = { device: "studio-device", trustId: "trust", grant: "g" };

it("sends a linked thread's approvals and answers to its own computer, never this one", async () => {
  const there = under({ ...studio, disabled: false, held: false });
  await there.resolveApproval("a1", "deny" as never);
  await there.answerQuestion("a2", { Size: "Big" } as never);
  expect(nimis.desktop.mock.calls).toEqual([
    [{ op: "human", ...studio, method: "resolveApproval", args: ["a1", "deny"] }],
    [{ op: "human", ...studio, method: "answerQuestion", args: ["a2", { Size: "Big" }] }],
  ]);
  expect(nimis.resolveApproval).not.toHaveBeenCalled();
  expect(nimis.answerQuestion).not.toHaveBeenCalled();
});

it("decides nothing while the computer is away or only shares to view", async () => {
  for (const off of [{ held: true }, { disabled: true }]) {
    const there = under({ ...studio, ...off });
    expect(there.off).toBe(true);
    await expect(there.resolveApproval("a1", "deny" as never)).rejects.toThrow();
  }
  expect(nimis.desktop).not.toHaveBeenCalled();
  expect(nimis.resolveApproval).not.toHaveBeenCalled();
});

it("holds what the side panels would do while the computer is away, and says a picture isn't there yet", async () => {
  vi.stubGlobal("window", { nimis, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  const [{ SubagentControls }, { Thumbnail }, { BrowserPanel }] = await Promise.all([import("./Subagents"), import("./ToolImages"), import("./BrowserPanel")]);
  const html = (owner: Parameters<typeof Owner.Provider>[0]["value"], element: ReactElement) =>
    renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Owner.Provider, { value: owner }, element)));
  const agent = { taskId: "k", toolUseId: "u", parentToolUseId: null, background: false } as never;
  const controls = createElement(SubagentControls, { threadId: "t", agent, status: "running", onError() {} } as never);
  const state = { threadId: "t", url: "http://localhost:3000/", title: "Demo", display: "none", viewport: "fit", error: null };
  const browser = createElement(BrowserPanel, { threadId: "t", state, missing: null, tab: false, onHide() {}, onError() {} } as never);
  const off = (markup: string) => (markup.match(/<button[^>]* disabled=""/g) ?? []).length;
  for (const panel of [controls, browser]) {
    expect(off(html({ ...studio, held: true }, panel))).toBeGreaterThan(off(html(studio, panel)));
    expect(off(html({ ...studio, disabled: true }, panel))).toBe(off(html({ ...studio, held: true }, panel)));
  }
  const picture = createElement(Thumbnail, { url: null, alt: "Shot", size: "large", onOpen() {} } as never);
  expect(html({ ...studio, held: true }, picture)).toContain("Image not loaded yet");
  // Nothing is on its way to one that's only viewed.
  expect(html({ ...studio, disabled: true }, picture)).toContain("Image no longer available");
});

it("decides here for this computer's own threads", async () => {
  const here = under(undefined);
  await here.resolveApproval("a1", "deny" as never);
  expect(here.off).toBe(false);
  expect(nimis.resolveApproval).toHaveBeenCalledWith("a1", "deny");
  expect(nimis.desktop).not.toHaveBeenCalled();
});

it("routes proposal previews, edits and cancellation to the decision owner", async () => {
  const there = under(studio);
  const draft = { kind: "role", name: "Reviewer" } as const;
  await there.reviewAssistantSettings("a");
  await there.approveAssistantSettings("a", "edited", "Desk");
  await there.cancelAssistantSettings("b");
  await there.reviewWorkerRole!("c");
  await there.approveWorkerRole("c", draft as never);
  await there.resolveApproval("d", false);
  expect(nimis.desktop.mock.calls).toEqual([
    ["reviewAssistantSettings", "a"], ["approveAssistantSettings", "a", "edited", "Desk"],
    ["cancelAssistantSettings", "b"], ["reviewWorkerRole", "c"], ["approveWorkerRole", "c", draft], ["resolveApproval", "d", false],
  ].map(([method, ...args]) => [{ op: "human", ...studio, method, args }]));
  await expect(under({ ...studio, disabled: true }).reviewAssistantSettings("a")).rejects.toThrow();
  expect(nimis.desktop).toHaveBeenCalledTimes(6);
});

it("explains how to review on an older owner without falling back locally", async () => {
  nimis.desktop.mockRejectedValueOnce(new Error("Unsupported decision."));
  await expect(under(studio).reviewAssistantSettings("a")).rejects.toThrow(/Update the linked computer/);
  expect(nimis.desktop).toHaveBeenCalledTimes(1);
});
