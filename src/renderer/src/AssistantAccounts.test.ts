import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { AssistantIntegrationAccess } from "@shared/assistantIntegrations";
import { calendarEditor, CalendarSettings } from "./AssistantAccounts";

const access: AssistantIntegrationAccess = {
  available: [{ id: "fixture", accountId: "work", serverId: "calendar.invalid", service: "calendar" }], revision: 7,
};
const input = { tokenScoped: true, accountId: "work", server: "calendar.invalid", token: "synthetic-private" };

it("shows linked destinations, credential boundaries and disconnect without grant controls", () => {
  const render = (disabled: boolean) => renderToStaticMarkup(createElement(CalendarSettings, {
    view: { access }, disabled, editor: { current: null },
  }));
  const html = render(false);
  expect(html).toContain("ordinary local sessions and delegated workers");
  expect(html).toContain("work · calendar.invalid");
  expect(html).toContain("account_info");
  expect(html).not.toMatch(/Revoke|Allow |grant|name="token"/);
  expect(html).toContain('type="password"');
  const pattern = html.match(/<input(?=[^>]*name="account")[^>]*pattern="([^"]+)"/)?.[1];
  expect(pattern).toBeDefined();
  const valid = new RegExp("^" + pattern + "$", "v");
  expect(valid.test("work-team@example.org")).toBe(true);
  expect(valid.test("me+work@example.org")).toBe(false);
  expect(render(true)).not.toContain("Review connection");
  expect(render(true)).toContain("Disconnect");
});

it.each(["connect", "disconnect"] as const)("ignores a stale %s result on either identity change", async action => {
  let complete!: (value: AssistantIntegrationAccess) => void;
  const pending = new Promise<AssistantIntegrationAccess>(resolve => { complete = resolve; });
  const api = {
    getAssistantIntegrationAccess: vi.fn(async () => access),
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
    getAssistantIntegrationAccess: load, connectAssistantCalendar: vi.fn(),
    cancelAssistantCalendarConnection: vi.fn(), disconnectAssistantCalendar: save,
  }, "home", "primary", update);
  await editor.load();
  await editor.disconnect("fixture");
  expect(update).toHaveBeenLastCalledWith({ error: expect.stringContaining("Reload") });
  expect(JSON.stringify(update.mock.calls)).not.toContain(input.token);
  const reload = editor.load();
  expect(update).toHaveBeenLastCalledWith({ busy: true, access: undefined });
  await reload;
  await editor.disconnect("fixture");
  expect(save).toHaveBeenLastCalledWith("home", "primary", 9, "fixture");
});

vi.mock("./httpBridge", () => ({ viaHttp: vi.fn(() => false) }));

it("shows calendar controls only for the selected ordinary home, on the Mac and a paired phone, and explains reset", async () => {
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
  expect(render("home")).toMatch(/Embedded browser.*Managed MCP accounts/s);
  expect(render("home", "private")).not.toMatch(/Embedded browser|Managed MCP accounts/);
});
