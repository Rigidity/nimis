import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { AssistantIntegrationAccess } from "@shared/assistantIntegrations";
import { calendarEditor, CalendarSettings } from "./AssistantAccounts";

const account = { accountId: "work", serverId: "calendar.invalid", service: "calendar" };
const access: AssistantIntegrationAccess = {
  available: [
    { ...account, id: "free", operation: "availability", tool: "free_busy" },
    { ...account, id: "read", operation: "read", tool: "events" },
    { ...account, id: "write", operation: "write", tool: "create_event" },
  ],
  grants: ["free"], revision: 7, unavailable: 0, inheritedTools: "unrestricted",
};
const input = { accountId: "work", server: "calendar.invalid", token: "synthetic-private" };

it("explains trust before connecting and distinguishes each grant and the disabled state", () => {
  const render = (disabled: boolean, unavailable = 0) => renderToStaticMarkup(createElement(CalendarSettings, {
    view: { access: { ...access, unavailable } }, disabled, editor: { current: null },
  }));
  const html = render(false);
  expect(html).toMatch(/trusts the server.*account_info.*Review connection/s);
  expect(html).toContain("structuredContent.busy");
  expect(html).toMatch(/Recreate those schedules.*Review connection/s);
  expect(html).not.toContain("Clear expired grants");
  expect(render(true, 1)).toContain("Clear expired grants");
  expect(html).toContain("Revoke free_busy for work on calendar.invalid");
  expect(html).toContain("Allow events for work on calendar.invalid");
  expect(html).toContain("Allow create_event for work on calendar.invalid");
  expect(html).toContain('type="password"');
  expect(html).not.toContain('name="token"');
  const pattern = html.match(/<input(?=[^>]*name="account")[^>]*pattern="([^"]+)"/)?.[1];
  expect(pattern).toBeDefined();
  const valid = new RegExp("^" + pattern + "$", "v");
  expect(valid.test("work-team@example.org")).toBe(true);
  expect(valid.test("me+work@example.org")).toBe(false);
  expect(render(true)).not.toContain("Review connection");
  expect(render(true)).toContain("Disconnect and revoke");
});

it.each(["connect", "disconnect"] as const)("ignores a stale %s result on either identity change", async action => {
  let complete!: (value: AssistantIntegrationAccess) => void;
  const pending = new Promise<AssistantIntegrationAccess>(resolve => { complete = resolve; });
  const api = {
    getAssistantIntegrationAccess: vi.fn(async () => access),
    setAssistantIntegrationGrants: vi.fn(),
    connectAssistantCalendar: vi.fn<Parameters<typeof calendarEditor>[0]["connectAssistantCalendar"]>(() => pending),
    cancelAssistantCalendarConnection: vi.fn(async () => {}),
    disconnectAssistantCalendar: vi.fn<Parameters<typeof calendarEditor>[0]["disconnectAssistantCalendar"]>(() => pending),
  };
  const update = vi.fn();
  const first = calendarEditor(api, "home", "primary", update);
  await first.load();
  const request = action === "connect" ? first.connect(input) : first.disconnect("free");
  first.close();
  if (action === "connect") {
    expect(api.connectAssistantCalendar).toHaveBeenCalledWith("home", "primary", 7, expect.any(String), input);
    expect(api.cancelAssistantCalendarConnection).toHaveBeenCalledWith("primary", api.connectAssistantCalendar.mock.calls[0][3]);
  } else {
    expect(api.disconnectAssistantCalendar).toHaveBeenCalledWith("home", "primary", 7, "free");
    expect(api.cancelAssistantCalendarConnection).not.toHaveBeenCalled();
  }
  const second = calendarEditor(api, action === "connect" ? "other" : "home", "replacement", update);
  await second.load();
  update.mockClear();
  complete({ ...access, revision: 8 });
  await request;
  expect(update).not.toHaveBeenCalled();
  expect(api.getAssistantIntegrationAccess).toHaveBeenLastCalledWith(action === "connect" ? "other" : "home", "replacement");
});

it("hides transport diagnostics and reloads the live revision after a failed save", async () => {
  const update = vi.fn();
  const save = vi.fn().mockRejectedValueOnce(new Error(input.token)).mockResolvedValueOnce(access);
  const load = vi.fn().mockResolvedValueOnce(access).mockResolvedValueOnce({ ...access, revision: 9 });
  const editor = calendarEditor({
    getAssistantIntegrationAccess: load, setAssistantIntegrationGrants: save, connectAssistantCalendar: vi.fn(),
    cancelAssistantCalendarConnection: vi.fn(), disconnectAssistantCalendar: vi.fn(),
  }, "home", "primary", update);
  await editor.load();
  await editor.grants([]);
  expect(update).toHaveBeenLastCalledWith({ error: expect.stringContaining("Reload") });
  expect(JSON.stringify(update.mock.calls)).not.toContain(input.token);
  const reload = editor.load();
  expect(update).toHaveBeenLastCalledWith({ busy: true, access: undefined });
  await reload;
  await editor.grants([]);
  expect(save).toHaveBeenLastCalledWith("home", "primary", 9, []);
});

vi.mock("./httpBridge", () => ({ viaHttp: vi.fn(() => false) }));

it("shows calendar controls only for the selected desktop home and explains reset", async () => {
  const { AssistantCard } = await import("./Assistant");
  const { viaHttp } = await import("./httpBridge");
  const render = (homeId?: string, privacy?: string) => renderToStaticMarkup(createElement(AssistantCard, {
    homeId, additional: false, home: "/synthetic", onOpenThread: vi.fn(),
    assistant: { privacy, id: "primary", assistantId: "home", provider: "codex", model: "gpt-5", permissionMode: "default" } as import("@shared/types").Thread,
    settings: { assistantProfiles: true, providers: ["codex"] } as import("@shared/types").Settings,
  }));
  expect(render("home")).toMatch(/Embedded browser.*Managed MCP accounts.*Reset or delete.*Disconnects managed MCP accounts/s);
  for (const privacy of ["private", "incognito", "unknown"]) {
    expect(render("home", privacy)).not.toMatch(/Embedded browser|Managed MCP accounts/);
  }
  expect(render("other")).not.toMatch(/Embedded browser|Managed MCP accounts/);
  expect(render()).not.toMatch(/Embedded browser|Managed MCP accounts/);
  vi.mocked(viaHttp).mockReturnValue(true);
  expect(render("home")).not.toMatch(/Embedded browser|Managed MCP accounts/);
});

it("distinguishes same-account custom grants from calendar access and shows effective worker limits", () => {
  const custom = { ...account, service: "custom", id: "custom", tool: "events", operation: "write" as const };
  const html = renderToStaticMarkup(createElement(CalendarSettings, {
    view: { access: { ...access, available: [...access.available, custom], grants: ["free", "custom"], workerChoices: ["free"] } },
    disabled: false, editor: { current: null },
  }));
  expect(html).toContain("Inherited provider tools remain unrestricted");
  expect(html).toContain("Custom MCP server");
  expect(html).toMatch(/free_busy.*Allowed.*Worker eligible/s);
  expect(html).toMatch(/Custom tool \(write\).*events.*Allowed.*Worker excluded/s);
  expect(html.match(/Disconnect and revoke/g)).toHaveLength(2);
});
