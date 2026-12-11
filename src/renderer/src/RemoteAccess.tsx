import { Smartphone, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { RemoteAccessPatch, RemoteAccessState, RemoteBind } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { errorText, showError } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { clockTime, timeAgoPhrase } from "./time";

const BINDS: { value: RemoteBind; label: string }[] = [
  { value: "localhost", label: "This Mac only" },
  { value: "tailnet", label: "Tailnet" },
];

/** Settings → Remote access: turning it on, where it listens, pairing a device and revoking them. Changes apply at once. */
export function RemoteAccessCard() {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  /** Why it can't be managed here: on a remote device, only the Mac can. */
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    window.nimis.getRemoteAccess().then(setState, (err: unknown) => setUnavailable(errorText(err)));
    return window.nimis.onEvent((e) => {
      if (e.type === "remote-access-updated") setState(e.state);
    });
  }, []);
  // The field shows the port in use whenever that changes.
  const statePort = state?.port;
  useEffect(() => {
    if (statePort !== undefined) setPort(String(statePort));
  }, [statePort]);

  if (unavailable) {
    return (
      <Card className="gap-0 py-0">
        <SettingRow title="Remote access" description={unavailable}>
          <span />
        </SettingRow>
      </Card>
    );
  }
  if (!state) return null;

  const run = async (action: () => Promise<RemoteAccessState>) => {
    setBusy(true);
    try {
      setState(await action());
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };
  const update = (patch: RemoteAccessPatch) => run(() => window.nimis.updateRemoteAccess(patch));
  const savePort = () => {
    const value = Number(port);
    if (value !== state.port) void update({ port: value });
  };

  return (
    <Card id="remote-access" className="gap-0 py-0">
      <SettingRow
        id="remote-enabled"
        title="Remote access"
        description={
          <>
            Use nimis from your phone or another computer: follow threads, reply, and answer approvals. Only devices you pair can get in. A paired device can do
            anything you can here, which includes running commands on this Mac through threads, so pair only your own.
          </>
        }
      >
        <Checkbox id="remote-enabled" checked={state.enabled} disabled={busy} onCheckedChange={(v) => void update({ enabled: v === true })} />
      </SettingRow>
      <SettingRow
        id="remote-bind"
        title="Listen on"
        description={
          state.bind === "localhost" ? (
            <>
              Only this Mac can connect. To reach it from your phone, share it on your tailnet with HTTPS by running{" "}
              <code>tailscale serve --bg {state.port}</code>, then open the address it prints.
            </>
          ) : (
            <>
              This Mac's Tailscale address, so devices on your tailnet can connect. Tailscale encrypts the connection, but nimis serves it as plain HTTP; for
              HTTPS, choose This Mac only and use <code>tailscale serve</code>.
            </>
          )
        }
      >
        <OptionSelect id="remote-bind" label="Listen on" options={BINDS} value={state.bind} onChange={(v) => void update({ bind: v })} disabled={busy} />
      </SettingRow>
      <SettingRow id="remote-port" title="Port" description="The port it listens on.">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            savePort();
          }}
        >
          <Input id="remote-port" inputMode="numeric" className="font-mono text-xs" value={port} onChange={(e) => setPort(e.target.value)} disabled={busy} />
          <Button type="submit" variant="outline" disabled={busy || port === String(state.port)}>
            Save
          </Button>
        </form>
      </SettingRow>
      {state.enabled && (
        <div className="flex flex-col gap-3 border-t px-4.5 py-4 text-sm">
          {state.error ? (
            <p className="flex gap-1.5 text-destructive">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {state.error}
            </p>
          ) : (
            state.url && (
              <p>
                Listening at <code className="select-all">{state.url}</code>
              </p>
            )
          )}
          <PairingPanel state={state} onPair={() => void run(() => window.nimis.startRemotePairing())} busy={busy} />
        </div>
      )}
      {state.devices.length > 0 && (
        <div className="border-t px-4.5 py-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-medium">Paired devices</span>
            {state.devices.length > 1 && (
              <Button size="xs" variant="ghost" className="text-destructive" onClick={() => void run(() => window.nimis.revokeRemoteDevice(null))} disabled={busy}>
                Revoke all
              </Button>
            )}
          </div>
          <ul className="flex flex-col gap-1.5">
            {state.devices.map((d) => (
              <li key={d.id} className="flex items-center gap-3 text-sm">
                <Smartphone className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate">{d.name}</div>
                  <div className="text-xs text-muted-foreground">
                    Paired {timeAgoPhrase(d.createdAt)}
                    {d.lastSeenAt !== null && `, last used ${timeAgoPhrase(d.lastSeenAt)}`}
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => void run(() => window.nimis.revokeRemoteDevice(d.id))} disabled={busy}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-2.5 text-xs text-muted-foreground">Revoking signs a device out at once. Turning remote access off cuts every device off until you turn it on again.</p>
        </div>
      )}
    </Card>
  );
}

function PairingPanel({ state, onPair, busy }: { state: RemoteAccessState; onPair: () => void; busy: boolean }) {
  // The code's expiry passes without an event when nobody uses it; hide it then.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!state.pairing) return;
    const id = setTimeout(() => setTick((t) => t + 1), Math.max(0, state.pairing.expiresAt - Date.now()) + 100);
    return () => clearTimeout(id);
  }, [state.pairing]);
  const pairing = state.pairing && state.pairing.expiresAt > Date.now() ? state.pairing : null;

  if (!pairing) {
    return (
      <div className="flex items-center gap-3">
        <p className="flex-1 text-xs text-muted-foreground">To add a device, open the address above on it (or the one tailscale serve gives) and enter a pairing code.</p>
        <Button variant="outline" onClick={onPair} disabled={busy || state.url === null}>
          Pair a device
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-4 rounded-lg bg-muted/50 p-3">
      <code className="text-2xl font-semibold tracking-widest select-all">{pairing.code}</code>
      <p className="flex-1 text-xs text-muted-foreground">
        Enter this code on the device's pairing page. It works once, until {clockTime(pairing.expiresAt)}, and stops working after a few wrong tries.
      </p>
      <Button variant="ghost" size="sm" onClick={onPair} disabled={busy}>
        New code
      </Button>
    </div>
  );
}
