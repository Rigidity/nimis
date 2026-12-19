import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog } from "@/components/ui/dialog";
import { ServerForm, formInbox } from "./ServerForms";
import { answers, parseForm, type Form } from "@shared/elicitation";

function render(form: Form, watchable = false) {
  const prompt = { ...form, watchable, title: "Worker title", thread: "worker-id", delegated: true, id: "fixture" };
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
  expect(html).not.toContain("watching thread");
  expect(render(form, true)).toContain("watching thread");
  for (const text of ["worker-id", "Worker title", "Delegated worker", "test-service", "Cancel", "Decline", "Send to server", "Never enter passwords"]) expect(html).toContain(text);
  expect(JSON.stringify(form)).not.toContain("ignored-prefill");
  const valid = { place: "Brooklyn", count: "2" };
  expect(answers(form, valid)).toEqual({ place: "Brooklyn", count: 2 });
  expect(answers(form, { ...valid, fraction: "0.25", yes: "false", region: "east", option: "regular" }))
    .toEqual({ place: "Brooklyn", count: 2, fraction: 0.25, yes: false, region: "east", option: "regular" });
  for (const patch of [{ place: "" }, { place: "🌊" }, { count: "1.1" }, { count: "11" }, { extra: "x" }, { yes: "no" }, { region: "south" },
    { place: "Bearer hidden" }, { place: "Note: Bearer abc" }, { place: "4111111111111111" }, { place: "000-00-0000" }, { option: "x" }, { day: "2026-02-30" }, { fraction: "Infinity" }]) {
    expect(answers(form, { ...valid, ...patch })).toBeUndefined();
  }
});

it.each([{ mode: "url", url: "https://example.invalid/hidden" }, { mode: "future" }, { message: "Enter your API key" },
  { message: "Enter your debit card number" }, { requestedSchema: { ...schema, properties: { ...schema.properties, entry: { type: "string", description: "Enter your API\nkey" } } } },
  { message: "Enter your wallet seed words" }, { message: "Enter the 6-digit code sent by SMS" },
  { message: "Enter the code from your authentication app" }, { message: "Enter your personal identification number" },
  { message: "Enter your TOTP" }, { message: "Enter your backup code" }, { message: "session cookie" }, { message: "Your signing key" },
  ...["cardNumber", "loginCode", "pass_word", "otpCode", "OTPCode", "TOTPCode", "otpcode", "TOTPCODE", "recoveryWords", "backupWords", "seedWords", "totp", "hotp", "pwd", "backupCode", "mfaCode", "bankPin", "cardCvv"].map(name => ({ requestedSchema: { ...schema, properties: { ...schema.properties, [name]: { type: "number" } } } })),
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

it("routes only the selected request and drops withdrawn and replayed responses", () => {
  const sent: string[] = [];
  const inbox = formInbox(() => {}, id => sent.push(id));
  const form = parseForm({ ...request, requestedSchema: { type: "object", properties: {} } })!;
  expect(render(form)).toContain("Accept request");
  for (const id of ["a", "b"]) inbox.receive(id, { ...form, id, title: id, thread: id, delegated: false });
  expect(inbox.current).toBeUndefined();
  inbox.select("a");
  inbox.select("b");
  expect(inbox.current?.thread).toBe("b");
  inbox.reply("a", { action: "accept", values: {} });
  inbox.reply("b", { action: "decline" });
  inbox.reply("b", { action: "cancel" });
  inbox.select("a");
  inbox.receive("a");
  inbox.reply("a", { action: "accept", values: {} });
  expect(inbox.pending.size).toBe(0);
  expect(sent).toEqual(["b"]);
});

it("accepts an ordinary number without soliciting sign-in details", () => {
  const form = parseForm({ ...request, message: "Which order number?", requestedSchema: {
    type: "object", properties: { order: { type: "integer" } }, required: ["order"],
  } })!;
  expect(answers(form, { order: "123456" })).toEqual({ order: 123456 });
});

it("keeps contact fields separate from requests for an emailed code", () => {
  const requestedSchema = { type: "object", properties: { email: { type: "string", format: "email" }, postalCode: { type: "string" } } };
  const contact = parseForm({ ...request, message: "Enter email and postal code", requestedSchema })!;
  const values = { email: "sample@example.org", postalCode: "12345" };
  expect(answers(contact, values)).toEqual(values);
  const login = parseForm({ ...request, message: "Enter the code sent by email", requestedSchema })!;
  expect(answers(login, values)).toBeUndefined();
});
