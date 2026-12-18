import { useLayoutEffect, useRef, useState } from "react";
import { type AssistantIntegrationAccess, type CalendarConnection } from "@shared/assistantIntegrations";
import type { NimisApi } from "@shared/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingRow } from "./FormParts";

type EditorApi = Pick<NimisApi, "getAssistantIntegrationAccess" | "connectAssistantCalendar" |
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
    close() {
      closed = true;
      if (attempt) void api.cancelAssistantCalendarConnection(primary, attempt).catch(() => {});
    },
  };
}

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
  // A connection waiting for the user's confirmation; its token stays only in memory until then.
  const [review, setReview] = useState<CalendarConnection>();
  // The token is cleared once the user confirms; the server and account stay for a retry.
  const form = useRef<HTMLFormElement>(null);
  return (
    <SettingRow stacked title="Managed MCP accounts"
      description="All ordinary local sessions and delegated workers can use every tool the connected server allows. The assistant home helps select an account. Provider permissions still apply.">
      <div className="space-y-3 text-sm" aria-busy={busy}>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {busy && <p role="status" className="text-muted-foreground">Checking account settings…</p>}
        {access && <>
          {!access.available.length && <p>No accounts linked from this home.</p>}
          {access.available.map(account => <div key={account.id} className="space-y-2 rounded-lg border p-3">
            <p className="break-all">{account.accountId} · {account.serverId} · {account.service === "calendar" ? "Calendar" : "Token-bound · unverified label"}</p>
            <Button size="sm" variant="outline" aria-label={`Disconnect ${account.accountId} on ${account.serverId} (${account.service})`} disabled={busy} onClick={() => void editor.current?.disconnect(account.id)}>Disconnect</Button>
          </div>)}
          {disabled ? <p>Enable this assistant to connect accounts.</p> : <details>
            <summary className="cursor-pointer font-medium">Connect a server</summary>
            <p className="mt-2 text-xs text-muted-foreground">Use a trusted HTTPS MCP server at /mcp and a token scoped to one account.
              Each call starts a new session. Pagination requires cursors that work across sessions. Keep secrets out of identifiers. Tokens stay in memory until disconnect, reset, deletion or restart.</p>
            <label className="mt-2 block"><input type="checkbox" checked={custom} disabled={busy} onChange={e => setCustom(e.target.checked)} /> Custom server with a single-account token</label>
            <p className="text-xs text-muted-foreground">{custom
              ? "The account ID is a local label. Use only when the server binds this token to one account. Nimis checks tool discovery and cannot verify the label."
              : "The calendar server must confirm the exact accountId and service calendar through account_info."}</p>
            <form ref={form} method="post" className="mt-3 space-y-2" autoComplete="off" onSubmit={event => {
              event.preventDefault();
              const fields = event.currentTarget;
              const value = (name: string) => (fields.elements.namedItem(name) as HTMLInputElement).value;
              const input = { tokenScoped: custom, server: value("server").trim(), accountId: value("account").trim(), token: fields.querySelector<HTMLInputElement>('input[type="password"]')!.value };
              setReview(input);
            }}>
              <label className="block">Server hostname (optional port, up to 100 characters)<Input name="server" maxLength={100} pattern="[a-zA-Z0-9.\-]+(:[0-9]{1,5})?" placeholder="calendar.example.org" required spellCheck={false} /></label>
              <label className="block">Account ID (up to 100 letters A–Z or a–z, digits, _, @, . or -)<Input name="account" maxLength={100} pattern="[a-zA-Z0-9_@.\-]+" required spellCheck={false} /></label>
              <label className="block">Account token<Input type="password" maxLength={8192} required autoComplete="new-password" /></label>
              <Button size="sm" type="submit" disabled={busy}>Review connection</Button>
            </form>
          </details>}
        </>}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void editor.current?.load()}>Reload accounts</Button>
      </div>
      <AlertDialog open={!!review} onOpenChange={open => { if (!open) setReview(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send the account token to this {review?.tokenScoped ? "custom" : "calendar"} MCP server?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 break-words">
                <p className="break-all font-mono text-xs">https://{review?.server}/mcp</p>
                <p className="break-all">Account {review?.accountId}</p>
                <p>{review?.tokenScoped
                  ? "This label is local. The token must identify a single account on this server."
                  : "The server must confirm this account via account_info."}</p>
                <p>All ordinary local sessions, including delegated workers, can use this connection until disconnected.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => {
              if (review) void editor.current?.connect({ ...review, confirmed: true });
              const token = form.current?.querySelector<HTMLInputElement>('input[type="password"]');
              if (token) token.value = "";
              setReview(undefined);
            }}>Connect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingRow>
  );
}
