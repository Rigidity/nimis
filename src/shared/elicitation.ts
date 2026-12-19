import { hasCredentialMarker, hasOpaqueValue } from "./credentialMarkers";
import { z } from "zod";

const response = z.record(z.string(), z.string().max(4096));
const label = z.string().min(1).max(512);
const common = { title: label.optional(), description: label.optional() };
const length = z.int().min(0).max(4096);
const field = z.union([
  z.strictObject({ ...common, type: z.literal("boolean"), default: z.boolean().optional() }),
  z.strictObject({ ...common, type: z.enum(["number", "integer"]), default: z.number().optional(),
    minimum: z.number().optional(), maximum: z.number().optional() }),
  z.strictObject({ ...common, type: z.literal("string"), default: z.string().optional(),
    minLength: length.optional(), maxLength: length.optional(), format: z.enum(["email", "date"]).optional() }),
  z.strictObject({ ...common, type: z.literal("string"), default: z.string().optional(),
    enum: z.array(label).min(1).max(100), enumNames: z.array(label).max(100).optional() }),
  z.strictObject({ ...common, type: z.literal("string"), default: z.string().optional(),
    oneOf: z.array(z.strictObject({ const: label, title: label })).min(1).max(100) }),
]);
const schema = z.strictObject({
  type: z.literal("object"), $schema: z.string().optional(),
  properties: z.record(z.string().min(1).max(128), field), required: z.array(label).optional(),
});

export type Field = z.infer<typeof field> & { name: string; required: boolean };
export type Form = { server: string; environment?: string; message: string; fields: Field[]; unsupported?: string };
export type Prompt = Form & { id: string; thread: string; title: string; delegated: boolean };
export type Reply = { action: "accept"; values: Record<string, string> } | { action: "cancel" | "decline" };

function unsafe(text: string) {
  const normalized = text.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "");
  const words = normalized.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/_/g, " ");
  const compact = normalized.replace(/[\s_-]/g, "");
  return hasCredentialMarker(normalized) || hasCredentialMarker(compact) ||
    /passcode|passkey|onetime|twofactor|multifactor|authenticator|mnemonic|personalidentificationnumber|digitcode|authenticationapp/i.test(compact) ||
    /([th]?otp|mfa|2fa|access|backup|login|signin|auth|authentication|authorization|verification|security|recovery|rescue|validation|sms|challenge|confirmation|unlock)(code|key|phrase|words|pin)|seed(phrase|words)|walletseed|debitcard|creditcard|card(number|details)|payment(card|details)|bankaccount|socialsecurity/i.test(compact) ||
    (/code/i.test(compact.replace(/(?:postal|zip|country|area)code/gi, "")) && /sms|textmessage|email|sentto|sentby|signin|signingin|login|authenticat|verif|recovery/i.test(compact)) ||
    /\b(pin|[th]?otp|pwd|cvv2?|cvc2?|2fa|mfa|ssn)\b|[\u202a-\u202e\u2066-\u2069]/i.test(words);
}

// Never render server defaults, links, metadata or partially understood forms.
export function parseForm(p: Record<string, unknown>): Form | undefined {
  if (typeof p.serverName !== "string" || !p.serverName.trim()) return;
  const server = p.serverName;
  if (server.length > 256 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(server)) return;
  const environment = typeof p.environmentId === "string" ? p.environmentId : undefined;
  const unavailable = (unsupported: string): Form => ({ server, environment, message: "", fields: [], unsupported });
  if (p.mode === "url") return unavailable("External sign-in links cannot be opened here. Use the service’s official site or Codex to finish setup, then retry.");
  const unsupported = () => unavailable("This request uses an unsupported form. Complete it in Codex or ask the server for simpler fields.");
  if (p.mode !== "form" && p.mode !== "openai/form" && p.mode !== "openaiForm") return unsupported();
  const message = p.message;
  const parsed = schema.safeParse(p.requestedSchema);
  if (!parsed.success || typeof message !== "string" || !message.trim() || message.length > 2048) return unsupported();
  const { properties, required = [] } = parsed.data;
  const names = Object.keys(properties);
  if (names.length > 32 || required.some(name => !Object.hasOwn(properties, name)) ||
      names.length !== Object.keys((p.requestedSchema as { properties: object }).properties).length) return unsupported();
  const fields: Field[] = [];
  for (const [name, spec] of Object.entries(properties)) {
    if (Object.hasOwn(Object.prototype, name) || !name.trim() ||
        ("enumNames" in spec && spec.enumNames && spec.enumNames.length !== spec.enum.length) ||
        ("minimum" in spec && spec.minimum !== undefined && spec.maximum !== undefined && spec.minimum > spec.maximum) ||
        ("minLength" in spec && spec.minLength !== undefined && spec.maxLength !== undefined && spec.minLength > spec.maxLength)) return unsupported();
    const { default: ignored, ...rest } = spec;
    fields.push({ ...rest, name, required: required.includes(name) });
  }
  // Pair each field with its own context. Unrelated contact fields such as
  // email and postalCode must not be mistaken for a sign-in code.
  if (unsafe(message) || fields.some(f => {
    const labels = [f.name, f.title ?? "", f.description ?? "", ...(choices(f) ?? []).flatMap(choice => [choice.label, choice.value])];
    return labels.some(unsafe) || unsafe([message, ...labels].join(" "));
  })) return unavailable("Do not enter credentials here. Authenticate directly with the service, then retry.");
  return { server, environment, fields, message };
}

export function choices(f: Field) {
  if (f.type === "boolean") return [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];
  if ("enum" in f) return f.enum.map((value, i) => ({ value, label: f.enumNames?.[i] ?? value }));
  if ("oneOf" in f) return f.oneOf.map(o => ({ value: o.const, label: o.title }));
}

function sensitive(value: string) {
  return unsafe(value) || hasOpaqueValue(value) || /\b\d{3}-\d{2}-\d{4}\b|(?:\d[ -]?){13,19}/.test(value);
}

// Only parsed forms reach this boundary. Desktop registration metadata never
// belongs in a provider transcript. Screen visible choices just like answers.
export function watcherForm({ server, fields, message, unsupported }: Form): Form | undefined {
  if (unsupported || sensitive(server) || sensitive(message)) return;
  for (const f of fields) {
    if ([f.name, f.title ?? "", f.description ?? ""].some(sensitive)
      || choices(f)?.some(choice => sensitive(choice.label) || sensitive(choice.value))) return;
  }
  return { server, fields, message };
}

export function answers(form: Form, input: unknown) {
  const parsed = response.safeParse(input);
  if (form.unsupported || !parsed.success || Object.keys(parsed.data).some(k => !form.fields.some(f => f.name === k))) return;
  const content: Record<string, string | number | boolean> = {};
  for (const f of form.fields) {
    const v = parsed.data[f.name];
    if (!v) {
      if (f.required) return;
      continue;
    }
    if (typeof v !== "string" || sensitive(v)) return;
    const options = choices(f);
    if (options && !options.some(o => o.value === v)) return;
    if (f.type === "boolean") content[f.name] = v === "true";
    else if (f.type === "string") {
      if (!("oneOf" in f) && !("enum" in f)) {
        const length = Array.from(v).length;
        if (length < (f.minLength ?? 0) || length > (f.maxLength ?? 4096) ||
            (f.format === "email" && !z.email().safeParse(v).success) ||
            (f.format === "date" && !z.iso.date().safeParse(v).success)) return;
      }
      content[f.name] = v;
    } else {
      const n = Number(v);
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(n) ||
          (f.type === "integer" && !Number.isSafeInteger(n)) || n < (f.minimum ?? -Infinity) || n > (f.maximum ?? Infinity)) return;
      content[f.name] = n;
    }
  }
  return content;
}
