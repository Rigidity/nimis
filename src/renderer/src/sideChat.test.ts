import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { referenceText } from "@shared/messageRefs";
import type { SideExchange } from "@shared/sideChat";
import { answerToSend, Exchange, withUpdate } from "./SideChat";

const render = (exchange: Partial<SideExchange>, onSend: ((text: string) => void) | undefined = () => {}) =>
  renderToStaticMarkup(createElement(Exchange, { exchange: { question: "Why?", answer: "", status: "running", ...exchange }, onSend }));

it("offers to send only a finished answer, and only where the thread can take it", () => {
  const send = "Send to thread";
  expect(render({ status: "done", answer: "Because." })).toContain(send);
  expect(renderToStaticMarkup(createElement(Exchange, { exchange: { question: "Why?", answer: "Because.", status: "done" } }))).not.toContain(send);
  for (const status of ["running", "stopped", "failed"] as const) expect(render({ status, answer: "Bec" })).not.toContain(send);
});

it("sends an answer as plain text, which is no command or mention of the user's", () => {
  const onSend = vi.fn();
  const find = (node: unknown): (() => void) | undefined => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (!isValidElement<{ onClick?: () => void; children?: unknown }>(node)) return undefined;
    return node.props.onClick ?? find(node.props.children);
  };
  find(Exchange({ exchange: { question: "Why?", answer: "/review @notes.txt", status: "done" }, onSend }))!();
  expect(onSend).toHaveBeenCalledWith("From the side chat: /review @ notes.txt");
});

it("sends the skills, plugins and keywords an answer names as plain text", () => {
  expect(answerToSend("Run /review next.")).toBe("Run /review next.");
  expect(answerToSend("Send `$deploy staging`, [@x](plugin://x) or ultrathink.")).toBe("Send `$ deploy staging`, [@ x](plugin://x) or ultra think.");
});

it("adds updates to the chat, and waits for the exchanges before them", () => {
  const [a, b, c] = ["a", "b", "c"].map((question): SideExchange => ({ question, answer: "", status: "done" }));
  const chat = { exchanges: [a!, b!] };
  expect(withUpdate(chat, { from: 1, exchanges: [c!] })).toEqual({ exchanges: [a, c] });
  expect(withUpdate(chat, { from: 2, exchanges: [c!] })).toEqual({ exchanges: [a, b, c] });
  expect(withUpdate(chat, { from: 3, exchanges: [c!] })).toBe(chat);
  expect(withUpdate(chat, { exchanges: [], ended: "Gone." })).toEqual({ exchanges: [], ended: "Gone." });
});

it("shows a message reference in a question as a chip", () => {
  const ref = referenceText({ threadId: "t", seq: 3, title: "Fix it", author: "Claude", sent: "today", text: "Done." });
  const html = render({ question: `Why ${ref}?` });
  expect(html).toContain("Fix it");
  expect(html).not.toContain("Nimis thread t, seq 3)]");
});

it("says what it's doing, and how it ended", () => {
  expect(render({ activity: "Reading a.ts" })).toContain("Reading a.ts…");
  expect(render({ status: "stopped", error: "The thread was settled." })).toContain("Stopped. The thread was settled.");
  expect(render({ status: "failed", error: "It broke." })).toMatch(/role="alert"[^>]*>It broke\./);
});

it("renders a finished answer anew, so a diagram that fails at its end shows its source", () => {
  const answerKey = (status: SideExchange["status"]) => {
    const find = (node: unknown): ReactElement | undefined => {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!isValidElement<{ children?: unknown }>(node)) return undefined;
      return node.type === MessageResponse ? node : find(node.props.children);
    };
    return find(Exchange({ exchange: { question: "Why?", answer: "Because.", status } }))!.key;
  };
  expect(answerKey("running")).not.toBe(answerKey("done"));
  expect(answerKey("stopped")).toBe(answerKey("done"));
});
