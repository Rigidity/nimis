import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { RESPONSE_COMPONENTS, TextWithLinks } from "./Links";
import { sendsInFlight } from "./attachmentFiles";
import { reconciled, submissions, submit } from "./dashboard/submissions";
import { claimDictation, releaseDictation, pendingTranscripts } from "./voice";
import { DraftStore, drafts } from "./drafts";
import { unaddedPreferences } from "./reloadDrafts";
import { Autosave } from "./settingsDraft";
import { updateBatch } from "./ChangesPanel";
import { deliveries } from "./dashboard/keep";
import { externalLinkProps, externalTarget, openExternalLink, watchAnswerDrafts } from "./externalLink";

const pr = "https://github.com/acme/app/pull/12/files?diff=split#discussion";
afterEach(() => vi.unstubAllGlobals());

it("keeps the full PR destination in messages on iOS, including Home Screen launches", () => {
  for (const standalone of [true, false]) {
    vi.stubGlobal("navigator", { userAgent: "iPhone", standalone });
    const reply = createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, `[Review](${pr})`);
    for (const message of [reply, createElement(TextWithLinks, { text: pr })]) {
      expect(renderToStaticMarkup(message)).toContain(`href="${pr}" target="_self" rel="noreferrer"`);
    }
  }
});

it("only changes HTTPS GitHub PR destinations on mobile", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh", maxTouchPoints: 5 });
  expect(externalTarget(pr)).toBe("_self");
  for (const url of [
    pr.replace("pull", "issues"),
    pr.replace("https", "http"),
    pr.replace(".com", ".com.example"),
    pr.replace("github", "user@github"),
    "https://example.com/browse/APP-1",
    "javascript:void(0)",
    "https://github.com/a/b/pull/12/../../other",
  ]) {
    expect(externalTarget(url)).toBe("_blank");
  }
});

it("follows sidebar and toast actions synchronously on Android and preserves desktop opens", () => {
  const link = { click: vi.fn() };
  const open = vi.fn();
  vi.stubGlobal("document", { createElement: () => link, querySelector: () => null });
  vi.stubGlobal("window", { open });
  vi.stubGlobal("navigator", { userAgent: "Android" });
  openExternalLink(pr);
  expect(link).toMatchObject({ href: pr, target: "_self", rel: "noreferrer" });
  expect(link.click).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  for (const userAgent of ["Macintosh", "Electron/40 Mobile"]) {
    vi.stubGlobal("navigator", { userAgent });
    openExternalLink(pr);
    expect(open).toHaveBeenCalledWith(pr, "_blank", "noreferrer");
    open.mockClear();
  }
});

it("protects a linked reply or files added after render, then resumes same-tab navigation", () => {
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  const files = vi.fn();
  vi.stubGlobal("document", { querySelector: files });
  const { onClickCapture } = externalLinkProps(pr);
  const currentTarget = { target: "_self" } as HTMLAnchorElement;
  deliveries.set("peer", { draft: { revision: "1", text: "Wait" }, busy: false });
  try {
    onClickCapture!({ currentTarget });
    expect(currentTarget.target).toBe("_blank");
  } finally {
    deliveries.delete("peer");
  }
  for (const marker of ["[data-composer-files]", "[data-queue-editor]"]) {
    files.mockImplementationOnce((selector: string) => selector.split(", ").includes(marker) ? {} : null);
    onClickCapture!({ currentTarget });
    expect(currentTarget.target).toBe("_blank");
  }
  onClickCapture!({ currentTarget });
  expect(currentTarget.target).toBe("_self");
});

it("keeps the tab during a background upload or choice-only send, even after leaving the row", async () => {
  vi.stubGlobal("navigator", { userAgent: "Android" });
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("window", { nimis: { dashboardReply: async () => "sent" } });
  const { onClickCapture } = externalLinkProps(pr);
  const target = () => {
    const currentTarget = { target: "" } as HTMLAnchorElement;
    onClickCapture!({ currentTarget });
    return currentTarget.target;
  };
  sendsInFlight.start("thread");
  try {
    expect(target()).toBe("_blank");
  } finally {
    sendsInFlight.finish("thread");
  }
  expect(target()).toBe("_self");
  const send = submit("thread", { target: { outcome: "o", revision: 2 }, text: "", choice: "Add CSV" });
  expect(target()).toBe("_blank");
  await send;
  expect(target()).toBe("_self");
  reconciled(submissions());
});

it("keeps spoken drafts in the tab until transcription finishes", () => {
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  vi.stubGlobal("document", { querySelector: () => null });
  const { onClickCapture } = externalLinkProps(pr);
  const currentTarget = { target: "" } as HTMLAnchorElement;
  const recording = {};
  claimDictation(recording);
  try {
    onClickCapture!({ currentTarget });
    expect(currentTarget.target).toBe("_blank");
    pendingTranscripts.add(recording);
    releaseDictation(recording);
    onClickCapture!({ currentTarget });
    expect(currentTarget.target).toBe("_blank");
  } finally {
    releaseDictation(recording);
    pendingTranscripts.delete(recording);
  }
  onClickCapture!({ currentTarget });
  expect(currentTarget.target).toBe("_self");
});

it("keeps a draft after a failed write until saved, cleared or discarded", () => {
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  vi.stubGlobal("document", { querySelector: () => null });
  let saved = "";
  const storage = { getItem: () => saved, setItem: vi.fn((_key: string, _value: string): void => { throw Error("full"); }) };
  vi.stubGlobal("localStorage", storage);
  const { onClickCapture } = externalLinkProps(pr);
  const currentTarget = { target: "" } as HTMLAnchorElement;
  const target = () => {
    onClickCapture!({ currentTarget });
    return currentTarget.target;
  };
  const key = "thread:mobile";
  try {
    drafts.set(key, "Edit");
    expect(target()).toBe("_blank");
    storage.setItem.mockImplementationOnce((_key, value) => { saved = value; });
    drafts.set(key, "Updated");
    expect(target()).toBe("_self");
    saved = "Other tab";
    expect(target()).toBe("_blank");
    drafts.set(key, "");
    expect(target()).toBe("_self");
    drafts.set(key, "Edit again");
    expect(target()).toBe("_blank");
  } finally {
    drafts.discardThread("mobile");
  }
  expect(target()).toBe("_self");
});

it("checks local and linked answers and peer buffers at tap time", () => {
  vi.stubGlobal("navigator", { userAgent: "Android" });
  vi.stubGlobal("document", { querySelector: () => null });
  const { onClickCapture } = externalLinkProps(pr);
  const target = () => {
    const currentTarget = { target: "" } as HTMLAnchorElement;
    onClickCapture!({ currentTarget });
    return currentTarget.target;
  };
  const local = new Map();
  const peers = new Map();
  const active = [{ id: "request" }];
  const stop = watchAnswerDrafts(local, peers, active);
  try {
    const peer = { drafts: new DraftStore(() => undefined), questions: new Map() };
    peers.set("desktop", peer);
    for (const questions of [local, peer.questions]) {
      const choices = new Map();
      questions.set("request", choices);
      choices.set("answer", { other: "Later", picked: [] });
      expect(target()).toBe("_blank");
      choices.set("answer", { other: "", picked: [] });
      expect(target()).toBe("_self");
      choices.set("answer", { other: "", picked: ["Yes"] });
      expect(target()).toBe("_blank");
      questions.delete("request");
      expect(target()).toBe("_self");
    }
    local.set("request", new Map([["answer", { picked: ["Yes"], other: "" }]]));
    active.pop();
    expect(target()).toBe("_self");
    peer.drafts.set("thread:linked", "Wait");
    expect(target()).toBe("_blank");
    peers.clear();
    expect(target()).toBe("_self");
  } finally {
    stop();
  }
});

it("protects off-screen comments, preferences and autosaves until cleared", async () => {
  vi.stubGlobal("navigator", { userAgent: "Android" });
  vi.stubGlobal("document", { querySelector: () => null });
  const { onClickCapture } = externalLinkProps(pr);
  const target = () => {
    const currentTarget = { target: "" } as HTMLAnchorElement;
    onClickCapture!({ currentTarget });
    return currentTarget.target;
  };
  const batch = [{ quotes: [], body: "Rename", source: "Changes" }];
  try {
    updateBatch("t", batch);
    expect(target()).toBe("_blank");
    updateBatch("t", batch, true);
    expect(target()).toBe("_blank");
    updateBatch("t", []);
    expect(target()).toBe("_self");
    unaddedPreferences.set("t", "Use short titles");
    expect(target()).toBe("_blank");
  } finally {
    updateBatch("t", []);
    unaddedPreferences.delete("t");
  }
  expect(target()).toBe("_self");
  const edits = new Autosave<{ name: string }>();
  edits.edit({}, "name", "Demo", async () => {}, "name", null);
  expect(target()).toBe("_blank");
  edits.flush();
  await vi.waitFor(() => expect(target()).toBe("_self"));
});
