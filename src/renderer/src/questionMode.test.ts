import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { QuestionModes } from "@shared/dashboard";
import { QuestionSettings } from "./QuestionMode";

const selects = vi.hoisted(() => new Map<string, { value: string; onChange: (value: string) => void }>());
vi.mock("./OptionSelect", () => ({ OptionSelect: ({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }): ReactNode => (selects.set(id, { value, onChange }), null) }));

it("shows and changes each group's choice without touching the other", () => {
  const onChange = vi.fn<(value: QuestionModes) => void>();
  const html = renderToStaticMarkup(createElement(QuestionSettings, { value: { agents: "decide", own: "ask" }, onChange }));
  expect([...selects].map(([id, { value }]) => [id, value])).toEqual([["questions-agents", "decide"], ["questions-own", "ask"]]);
  // Each says what its choice does.
  expect(html.indexOf("It asks about the rest there.")).toBeLessThan(html.indexOf("The thread waits until you answer."));
  selects.get("questions-agents")!.onChange("ask");
  selects.get("questions-own")!.onChange("dashboard");
  expect(onChange.mock.calls).toEqual([[{ agents: "ask", own: "ask" }], [{ agents: "decide", own: "dashboard" }]]);
});
