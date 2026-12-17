import { expect, it, vi } from "vitest";
import { allowsIntegration, assertProviderAccess, invokeIntegration, type IntegrationAccess, type IntegrationBinding } from "./integrationAccess";

const calendar: IntegrationBinding = {
  assistantId: "home", service: "calendar", accountId: "work", serverId: "custom", tool: "query", operation: "availability",
};

function fixture() {
  const invoke = vi.fn(async () => "busy");
  const other = vi.fn(async () => "personal");
  const access: IntegrationAccess<string> = {
    assistantId: "home", grants: [calendar], caller: null, role: null,
    available: [{ ...calendar, invoke }, { ...calendar, assistantId: "second", accountId: "personal", invoke: other }],
  };
  const call = () => invokeIntegration(calendar, () => access);
  return { access, call, invoke, other };
}

it("routes the same service to separate accounts and never falls back after disconnection", async () => {
  const { access, call, invoke, other } = fixture();
  expect(allowsIntegration(calendar, access)).toBe(true);
  await expect(call()).resolves.toBe("busy");
  const second = access.available[1];
  access.available = [second];
  expect(allowsIntegration(calendar, access)).toBe(false);
  await expect(call()).rejects.toThrow(/unavailable/);
  expect(other).not.toHaveBeenCalled();
  access.assistantId = second.assistantId;
  access.grants = [second];
  await expect(invokeIntegration(second, () => access)).resolves.toBe("personal");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each(["grants", "caller", "role"] as const)("checks live %s even on cached calls", async key => {
  const { access, call, invoke } = fixture();
  access.caller = access.role = [calendar];
  await call();
  access[key] = [];
  await expect(call()).rejects.toThrow(/unavailable/);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("denies stale homes, ambiguous adapters and broader operations", async () => {
  const { access, call, invoke } = fixture();
  await expect(invokeIntegration(calendar, () => undefined)).rejects.toThrow(/unavailable/);
  for (const change of [{ assistantId: "second" }, { accountId: "" }, { service: "mail" }, { serverId: "shared" },
    { tool: "events" }, { operation: "read" }, { operation: "write" }] as const) {
    const binding = { ...calendar, ...change };
    access.available = [{ ...binding, invoke }];
    await expect(invokeIntegration(binding, () => access)).rejects.toThrow(/unavailable/);
  }
  access.available = [{ ...calendar, invoke }, { ...calendar, invoke }];
  await expect(call()).rejects.toThrow(/unavailable/);
  expect(invoke).not.toHaveBeenCalled();
});

it("rejects narrower dispatch with inherited tools", () => {
  expect(() => assertProviderAccess("restricted")).toThrow(/inherited tools/);
  expect(() => assertProviderAccess("unrestricted")).not.toThrow();
});

it.each(["caller", "role", "grants", "available", "assistantId"] as const)("isolates a change to only %s", async key => {
  const { access, call, invoke, other } = fixture();
  const alternate = { ...calendar, accountId: "personal" };
  if (key === "assistantId") access.assistantId = "second";
  else if (key === "available") access.available = [{ ...alternate, invoke: other }];
  else access[key] = [alternate];
  expect(allowsIntegration(calendar, access)).toBe(false);
  await expect(call()).rejects.toThrow(/unavailable/);
  expect(invoke).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
});

it("requires the active adapter to belong to the same assistant and uses its live replacement", async () => {
  const { access, call, invoke, other } = fixture();
  await call();
  access.available = [{ ...calendar, assistantId: "second", invoke: other }];
  await expect(call()).rejects.toThrow(/unavailable/);
  expect(other).not.toHaveBeenCalled();
  access.available = [{ ...calendar, invoke: other }];
  await expect(call()).resolves.toBe("personal");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each(["assistantId", "service", "accountId", "serverId", "tool"] as const)("denies a blank %s even when all records agree", async key => {
  const { access, invoke } = fixture();
  const binding = { ...calendar, [key]: "   " };
  access.assistantId = binding.assistantId;
  access.grants = [binding];
  access.available = [{ ...binding, invoke }];
  expect(allowsIntegration(binding, access)).toBe(false);
  await expect(invokeIntegration(binding, () => access)).rejects.toThrow(/unavailable/);
  expect(invoke).not.toHaveBeenCalled();
});
