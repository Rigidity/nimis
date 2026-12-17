import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog } from "@/components/ui/dialog";
import { ServerForm } from "./ServerForms";
import { answers, parseForm, type Form } from "@shared/elicitation";

function render(form: Form) {
  const prompt = { ...form, title: "Worker title", thread: "worker-id", delegated: true, id: "fixture" };
  return renderToStaticMarkup(createElement(Dialog, {}, createElement(ServerForm, { prompt, reply: () => { throw new Error("Unexpected reply"); } })));
}
const request = { serverName: "test-service", mode: "form", message: "Choose a location" };
const schema = { type: "object", properties: {
  place: { type: "string", minLength: 2, maxLength: 20, default: "ignored-prefill" },
  count: { type: "integer", minimum: 1, maximum: 10 },
  fraction: { type: "number" }, yes: { type: "boolean" },
  region: { type: "string", enum: ["east", "west"] },
  option: { type: "string", oneOf: [{ const: "regular", title: "Regular" }] },
  day: { type: "string", format: "date" },
}, required: ["place", "count"] };

it.each(["form", "openai/form", "openaiForm"])("validates complete %s answers without defaults", mode => {
  const form = parseForm({ ...request, mode, requestedSchema: schema })!;
  const html = render(form);
  for (const text of ["worker-id", "Worker title", "Delegated worker", "test-service", "Cancel", "Decline", "Send to server", "Never enter passwords"]) expect(html).toContain(text);
  expect(JSON.stringify(form)).not.toContain("ignored-prefill");
  const valid = { place: "Brooklyn", count: "2" };
  expect(answers(form, valid)).toEqual({ place: "Brooklyn", count: 2 });
  expect(answers(form, { ...valid, fraction: "0.25", yes: "false", region: "east", option: "regular" }))
    .toEqual({ place: "Brooklyn", count: 2, fraction: 0.25, yes: false, region: "east", option: "regular" });
  for (const patch of [{ place: "" }, { count: "1.1" }, { count: "11" }, { extra: "x" }, { yes: "no" }, { region: "south" },
    { place: "Bearer hidden" }, { option: "x" }, { day: "2026-02-30" }, { fraction: "Infinity" }]) {
    expect(answers(form, { ...valid, ...patch })).toBeUndefined();
  }
});

it.each([{ mode: "url", url: "https://example.invalid/hidden" }, { mode: "future" }, { message: "Enter your API key" },
  { requestedSchema: { ...schema, properties: { ...schema.properties, token: { type: "string" } } } },
  { requestedSchema: { ...schema, properties: { ...schema.properties, password: { type: "string", format: "password" } } } },
  { requestedSchema: { ...schema, properties: { ...schema.properties, nested: { type: "object" } } } },
])("explains an unsupported request without displaying a partial form", patch => {
  const form = parseForm({ ...request, requestedSchema: schema, ...patch })!;
  const html = render(form);
  expect(html).toContain('role="alert"');
  expect(html).not.toMatch(/<input|Send to server|ignored-prefill|example.invalid|Enter your API key/);
  expect(answers(form, {})).toBeUndefined();
});
