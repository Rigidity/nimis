import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { Smartphone, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { RemoteAccessPatch, RemoteAccessState, RemoteBind } from "@shared/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { errorText, showError } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { clockTime, timeAgoPhrase } from "./time";

const BINDS: { value: RemoteBind; label: string }[] = [
  { value: "localhost", label: "This computer only" },
  { value: "tailnet", label: "Tailnet" },
];

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1024 || port > 65535) throw new Error("Enter a port from 1024 to 65535.");
  return port;
}

const ports = new Autosave<{ port: string }>(showError);

/** Settings → Devices: turning it on, where it listens, pairing a device and revoking them. Changes apply at once. */
export function RemoteAccessCard() {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  /** Why remote access's state couldn't be loaded. */
  const [unavailable, setUnavailable] = useState<string | null>(null);
  /** The paired device this page runs on, when it isn't the Mac. Calls say; events (to every device) don't. */
  const [thisDevice, setThisDevice] = useState<string | null>();
  /** A change that would cut this device off, waiting for the user to confirm it. */
  const [cutOff, setCutOff] = useState<{ title: string; description: string; confirm: string; action: () => Promise<RemoteAccessState> } | null>(null);
  const { patch, pending, errors } = useEdits(ports);
  const [proposed, setProposed] = useState<string>();
  const port = proposed ?? patch.port ?? String(state?.port ?? "");
  const [busy, setBusy] = useState(false);

  const loaded = (next: RemoteAccessState) => {
    if (next.thisDevice) setThisDevice(next.thisDevice);
    setState(next);
  };

  useEffect(() => {
    let active = true;
    window.nimis.getRemoteAccess().then(next => {
      if (!active) return;
      setThisDevice(next.thisDevice ?? null);
      setState(current => current ?? next);
    }, (err: unknown) => { if (active) setUnavailable(errorText(err)); });
    const off = window.nimis.onEvent((e) => {
      if (e.type === "remote-access-updated") setState(e.state);
    });
    return () => { active = false; off(); };
  }, []);
  if (unavailable) {
    return (
      <Card className="gap-0 py-0">
        <SettingRow title="Remote access" description={unavailable}>
          <span />
        </SettingRow>
      </Card>
    );
  }
  if (!state || thisDevice === undefined) return <p role="status">Loading remote access…</p>;

  const run = async (action: () => Promise<RemoteAccessState>) => {
    setBusy(true);
    try {
      loaded(await action());
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };
  /** Runs `action`, first asking when it would cut off the device this page is on. */
  const guarded = (cutsOff: boolean, ask: { title: string; description: string; confirm: string }, action: () => Promise<RemoteAccessState>) => {
    if (cutsOff && thisDevice) setCutOff({ ...ask, action });
    else void run(action);
  };
  // Turning it off, or moving where it listens, drops this page's connection, which came in where it listened.
  const update = (patch: RemoteAccessPatch) =>
    guarded(
      patch.enabled === false || (patch.bind !== undefined && patch.bind !== state.bind) || (patch.port !== undefined && patch.port !== state.port),
      patch.enabled === false
        ? { title: "Turn off remote access?", description: "This device loses its connection at once. Only the computer running Nimis can turn remote access on again.", confirm: "Turn off" }
        : { title: "Move remote access?", description: "This device connects through the current address, so it loses its connection. Open Nimis again at the new address.", confirm: "Move it" },
      () => window.nimis.updateRemoteAccess(patch),
    );
  const revoke = (id: string | null) =>
    guarded(
      id === null || id === thisDevice,
      { title: id === null ? "Revoke every device?" : "Revoke this device?", description: "This device is signed out at once, and needs a new pairing code to get back in.", confirm: "Revoke" },
      () => window.nimis.revokeRemoteDevice(id),
    );
  const changePort = (text: string) => {
    if (thisDevice) return setProposed(text);
    ports.edit({ port: String(state.port) }, "port", text, async ({ port }) => {
      await window.nimis.updateRemoteAccess({ port: parsePort(port ?? "") });
    }, "port", 700);
  };
  const confirmPort = () => {
    if (proposed === undefined) return;
    try {
      const port = parsePort(proposed);
      setProposed(undefined);
      if (port !== state.port) update({ port });
    } catch (error) {
      showError(error);
    }
  };

  return (
    <Card id="remote-access" className="gap-0 py-0">
      <SettingRow
        id="remote-enabled"
        title="Remote access"
        description="Use Nimis from your phone or another browser: follow threads, reply and answer approvals. Pair only devices you trust. They can read shared threads and run commands here and on linked computers that allow control."
        compact
      >
        <Checkbox id="remote-enabled" checked={state.enabled} disabled={busy} onCheckedChange={(v) => update({ enabled: v === true })} />
      </SettingRow>
      <SettingRow
        id="remote-bind"
        title="Listen on"
        description={
          state.bind === "localhost" ? (
            <>
              Only the computer running Nimis can connect. To reach it from your phone, share it on your tailnet with HTTPS by running{" "}
              <code>tailscale serve --bg {state.port}</code>, then open the address it prints.
            </>
          ) : (
            <>
              The Tailscale address of that computer, so devices on your tailnet can connect. Tailscale encrypts the connection, but Nimis serves it as plain HTTP; for
              HTTPS, choose This computer only and use <code>tailscale serve</code>.
            </>
          )
        }
      >
        <OptionSelect id="remote-bind" label="Listen on" options={BINDS} value={state.bind} onChange={(v) => update({ bind: v })} disabled={busy} />
      </SettingRow>
      <SettingRow id="remote-port" title="Port" description="The port it listens on.">
        <Input id="remote-port" inputMode="numeric" className="font-mono text-xs" value={port}
          onChange={e => changePort(e.target.value)} onBlur={confirmPort}
          onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} disabled={busy} />
        {thisDevice ? <p className="mt-1 text-xs text-muted-foreground">Changing ports disconnects this device. Confirm when leaving the field.</p> : (pending || errors.length > 0) && <AutosaveStatus queue={ports} />}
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
              <Button size="xs" variant="ghost" className="text-destructive" onClick={() => revoke(null)} disabled={busy}>
                Revoke all
              </Button>
            )}
          </div>
          <ul className="flex flex-col gap-1.5">
            {state.devices.map((d) => (
              <li key={d.id} className="flex items-center gap-3 text-sm">
                <Smartphone className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate">
                    {d.name}
                    {d.id === thisDevice && <span className="text-muted-foreground"> (this device)</span>}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Paired {timeAgoPhrase(d.createdAt)}, last used {timeAgoPhrase(d.lastSeenAt)}
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => revoke(d.id)} disabled={busy}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-2.5 text-xs text-muted-foreground">Revoking signs a device out at once. Turning remote access off cuts every device off until you turn it on again.</p>
        </div>
      )}
      <AlertDialog open={cutOff !== null} onOpenChange={(open) => !open && setCutOff(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{cutOff?.title}</AlertDialogTitle>
            <AlertDialogDescription>{cutOff?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => cutOff && void run(cutOff.action)}>
              {cutOff?.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
