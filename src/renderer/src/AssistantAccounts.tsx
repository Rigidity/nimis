import { useLayoutEffect, useRef, useState } from "react";
import { validCustomTools, type AssistantIntegrationAccess, type CalendarConnection, type IntegrationChoice } from "@shared/assistantIntegrations";
import type { NimisApi } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingRow } from "./FormParts";

type EditorApi = Pick<NimisApi, "getAssistantIntegrationAccess" | "setAssistantIntegrationGrants" | "connectAssistantCalendar" |
  "cancelAssistantCalendarConnection" | "disconnectAssistantCalendar">;
type View = { access?: AssistantIntegrationAccess; busy?: boolean; error?: string };

// One editor per selected home and primary. A late response can never update a new selection.
export function calendarEditor(api: EditorApi, home: string, primary: string, update: (view: View) => void) {
  let closed = false;
  let busy = false;
  let access: AssistantIntegrationAccess | undefined;
  let attempt: string | undefined;
  async function run(request: () => Promise<AssistantIntegrationAccess>, error: string) {
    if (closed || busy) return;
    busy = true;
    update({ access, busy });
    try {
      access = await request();
      if (!closed) update({ access });
    } catch {
      access = undefined;
      if (!closed) update({ error });
    } finally {
      attempt = undefined;
      busy = false;
    }
  }
  return {
    load: () => run(() => api.getAssistantIntegrationAccess(home, primary), "Account settings unavailable."),
    connect: (input: CalendarConnection) => run(() => {
      attempt = crypto.randomUUID();
      return api.connectAssistantCalendar(home, primary, access!.revision, attempt, input);
    }, "Connection cancelled or failed. Check the account, token and server requirements."),
    disconnect: (id: string) => run(() => api.disconnectAssistantCalendar(home, primary, access!.revision, id),
      "Unable to disconnect. Reload to check the account."),
    grants: (ids: string[]) => run(() => api.setAssistantIntegrationGrants(home, primary, access!.revision, ids),
      "Change cancelled or unavailable. Reload to check current access."),
    close() {
      closed = true;
      if (attempt) void api.cancelAssistantCalendarConnection(primary, attempt).catch(() => {});
    },
  };
}

const labels = { availability: "View busy times", read: "Read event details", write: "Create events" };

export function AssistantAccounts({ home, primary, disabled }: { home: string; primary: string; disabled: boolean }) {
  const [view, setView] = useState<View>({ busy: true });
  const editor = useRef<ReturnType<typeof calendarEditor> | null>(null);
  useLayoutEffect(() => {
    const selected = calendarEditor(window.nimis, home, primary, setView);
    editor.current = selected;
    void selected.load();
    return () => selected.close();
  }, [home, primary]);
  return <CalendarSettings view={view} disabled={disabled} editor={editor} />;
}

export function CalendarSettings({ view, disabled, editor }: {
  view: View;
  disabled: boolean;
  editor: { current: ReturnType<typeof calendarEditor> | null };
}) {
  const { access, busy, error } = view;
  const [custom, setCustom] = useState(false);
  const accounts = new Map<string, IntegrationChoice[]>();
  for (const choice of access?.available ?? []) {
    if (choice.service !== "calendar" && choice.service !== "custom") continue;
    const key = JSON.stringify([choice.service, choice.serverId, choice.accountId]);
    const group = accounts.get(key) ?? [];
    group.push(choice);
    accounts.set(key, group);
  }
  return (
    <SettingRow stacked title="Managed MCP accounts"
      description="Set access for this assistant on this Mac. Managed tools aren’t connected to agent sessions yet. Inherited provider tools remain unrestricted. Launches requiring narrower provider access are unsupported.">
      <div className="space-y-3 text-sm" aria-busy={busy}>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {busy && <p role="status" className="text-muted-foreground">Checking account settings…</p>}
        {access && <>
          <p className="text-xs text-muted-foreground">Connecting or disconnecting an account or changing grants invalidates existing schedules routed through this assistant. Recreate those schedules after changes.</p>
          <p>Worker preview without a role · {disabled || !access.workerChoices ? "Unavailable" : access.workerChoices.length + " eligible tools"}.
            {" "}Plan mode excludes writes. Reload for the latest access.</p>
          {accounts.size === 0 && <p className="text-muted-foreground">No accounts connected.</p>}
          {access.unavailable > 0 && <div className="space-y-2">
            <p role="status">Some grants expired. Clear them to schedule work without reconnecting, or reconnect and approve each tool again.</p>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void editor.current?.grants(access.grants)}>
              Clear expired grants
            </Button>
          </div>}
          {Array.from(accounts.values(), group => {
            const first = group[0];
            return <fieldset key={first.id} disabled={busy} className="min-w-0 space-y-2 rounded-lg border p-3">
              <legend className="max-w-full break-all px-1 font-medium">{first.service} · {first.accountId} · {first.serverId}</legend>
              {group.map(choice => {
                const granted = access.grants.includes(choice.id);
                return <div key={choice.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 break-all">{choice.service === "custom" ? "Custom tool (write)" : labels[choice.operation]} <span className="text-xs text-muted-foreground">({choice.tool}) · {granted ? "Allowed" : "Off"} · {disabled || !access.workerChoices ? "Preview unavailable" : access.workerChoices.includes(choice.id) ? "Worker eligible" : "Worker excluded"}</span></span>
                  <Button size="sm" variant="outline" className="shrink-0" disabled={disabled && !granted}
                    aria-label={`${granted ? "Revoke" : "Allow"} ${choice.tool} for ${first.accountId} on ${first.serverId} (${first.service})`}
                    onClick={() => void editor.current?.grants(granted ? access.grants.filter(id => id !== choice.id) : [...access.grants, choice.id])}>
                    {granted ? "Revoke" : "Allow"}
                  </Button>
                </div>;
              })}
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void editor.current?.disconnect(first.id)}>
                Disconnect and revoke
              </Button>
            </fieldset>;
          })}
          {disabled ? <p>Enable this assistant to connect accounts or grant access.</p> : <details>
            <summary className="cursor-pointer font-medium">Connect a server</summary>
            <p className="mt-2 text-xs text-muted-foreground">Use a trusted HTTPS MCP server at /mcp and a token scoped to one account.
              Nimis trusts the server to enforce that scope and report the exact account in account_info.
              Use identifiers without secrets. Tokens stay in memory until disconnect, reset, deletion or restart.</p>
            <label className="mt-2 block"><input type="checkbox" checked={custom} disabled={busy} onChange={e => setCustom(e.target.checked)} /> Custom MCP server</label>
            {custom ? <p className="text-xs text-muted-foreground">The server must report structured service “custom” and accountId, list each named tool once,
              and accept a single input string per tool with a text response. Each tool requires write access regardless of server hints.
              Custom grants never authorize document memory.</p> : <p className="text-xs text-muted-foreground">
              It must return structured service “calendar” and accountId, and list free_busy, events or create_event.
              The server must accept start and end timestamps with offsets, plus a title for event creation.
              free_busy must return structuredContent.busy as an array of start and end timestamps. Event reads and creation return text.</p>}
            <form key={String(custom)} method="post" className="mt-3 space-y-2" autoComplete="off" onSubmit={event => {
              event.preventDefault();
              const form = event.currentTarget;
              const value = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value;
              const customTools = custom ? value("tools").split(",").map(name => name.trim()) : undefined;
              if (customTools && !validCustomTools(customTools)) {
                const field = form.elements.namedItem("tools") as HTMLInputElement;
                field.setCustomValidity("Use 1–20 unique tool names in the format shown. Registry tool account_info is reserved.");
                field.reportValidity();
                return;
              }
              const input = { ...(customTools ? { customTools } : {}), server: value("server").trim(), accountId: value("account").trim(), token: form.querySelector<HTMLInputElement>('input[type="password"]')!.value };
              form.reset();
              void editor.current?.connect(input);
            }}>
              <label className="block">Server hostname (optional port, up to 100 characters)<Input name="server" maxLength={100} pattern="[a-zA-Z0-9.\-]+(:[0-9]{1,5})?" placeholder="calendar.example.org" required spellCheck={false} /></label>
              <label className="block">Account ID (up to 100 letters A–Z or a–z, digits, _, @, . or -)<Input name="account" maxLength={100} pattern="[a-zA-Z0-9_@.\-]+" required spellCheck={false} /></label>
              {custom && <label className="block">Tool names (1–20 unique names, comma-separated, start with a letter, up to 64 letters, digits, underscores or hyphens, excluding account_info)
                <Input name="tools" onInput={e => e.currentTarget.setCustomValidity("")} maxLength={1400} placeholder="search, update" required spellCheck={false} /></label>}
              <label className="block">Account token<Input type="password" maxLength={8192} required autoComplete="new-password" /></label>
              <Button size="sm" type="submit" disabled={busy}>Review connection</Button>
            </form>
          </details>}
        </>}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void editor.current?.load()}>Reload accounts</Button>
      </div>
    </SettingRow>
  );
}
