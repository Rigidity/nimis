import { useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { replyText, type Thread } from "@shared/types";
import type { DesktopState, DesktopView, DesktopUpdate, DesktopAction } from "@shared/desktop";
import { FormPage } from "./FormParts";
import { PendingApproval } from "./Timeline";
import { providerLabel } from "@shared/providers";
import { Owner, useDecisionOwner } from "./decisionOwner";
import { showError, errorText } from "./errors";

export function useDesktops(includeThreads = false) {
  const [state, set] = useState<DesktopState>();
  const [snapshot, update] = useState<{ device: string; trustId?: string; access: DesktopState["peerSharing"]; view: Omit<DesktopView, "work"> }>();
  const view = state?.directory ?? (snapshot && snapshot.access === state?.peerSharing &&
    snapshot.device === state?.device && snapshot.trustId === state.trustId ? snapshot.view : undefined);
  const [error, failed] = useState("");
  const [ready, setReady] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!includeThreads) setReady(false);
    let done = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { state } = await window.nimis.desktop({ op: "state" });
        if (done) return;
        set(state);
        const view =
          state?.directory ?? (includeThreads && state?.online && state.peerSharing !== "off" && state.features.includes("decisions/1")
            ? (await window.nimis.desktop({ op: "view", device: state.device!, trustId: state.trustId! })).view
            : undefined);
        if (!done) {
          setReady(!!view);
          if (view && state?.device && !state.directory) update({ view, device: state.device, trustId: state.trustId, access: state.peerSharing });
          if (!state?.device || state.directory || state.peerSharing === "off") update(undefined);
          failed(
            state?.device && !view && includeThreads && state.peerSharing !== "off"
              ? "Offline or incompatible. Saved conversations may be out of date. Answers are disabled."
              : "",
          );
        }
      } catch (e) {
        if (!done) {
          failed(errorText(e));
        }
      } finally {
        if (!done) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [revision, includeThreads]);
  return {
    state,
    view,
    error: error || (includeThreads && view && !ready ? "Refreshing paired threads…" : ""),
    refresh: () => refresh((n) => n + 1),
  };
}
function Connection({ state }: { state: DesktopState }) {
  return (
    <p className="wrap-anywhere font-medium">
      {state.url} · {state.online ? state.path : "Offline"} {state.error}
    </p>
  );
}
function OtherThread({ thread }: { thread: Thread }) {
  const api = useDecisionOwner();
  const [messages, set] = useState<string[]>([]);
  const [failed, fail] = useState(false);
  const [retry, reload] = useState(0);
  useEffect(() => {
    let done = false;
    void api
      .getEvents(thread.id)
      .then((events) => {
        if (!done) {
          fail(false);
          set(
            events
              .flatMap(({ event: e }) => {
                if (e.kind === "user") return [(e.fromUser ? "You" : "Task") + " · " + e.text];
                if (e.kind === "error") return ["Error · " + e.text];
                if (e.kind !== "reply") return [];
                const text = replyText(e);
                return text.trim() ? [(e.agent ? "Sub-agent" : "Reply") + " · " + text] : [];
              })
              .slice(-20),
          );
        }
      })
      .catch(() => {
        if (!done) fail(true);
      });
    return () => {
      done = true;
    };
  }, [thread.id, thread.updatedAt, retry]);
  return (
    <Card
      tabIndex={-1}
      ref={(node) => {
        if (node && node.dataset.focused !== "yes") {
          node.dataset.focused = "yes";
          node.focus();
          node.scrollIntoView({ block: "center" });
        }
      }}
      className="max-h-80 overflow-auto p-4 text-sm"
    >
      {failed && <Button onClick={() => reload((n) => n + 1)}>Messages unavailable · Retry</Button>}
      <p>Paired desktop · Latest 20 messages</p>
      <strong>
        {thread.title} · {thread.status}
      </strong>
      {messages.map((text, i) => (
        <p key={i} className="whitespace-pre-wrap wrap-anywhere">
          {text}
        </p>
      ))}
    </Card>
  );
}
export function PairedActions({
  current,
  view,
  error,
  online,
}: {
  current: Thread;
  view: Pick<DesktopView, "approvals">;
  error: string;
  online: boolean;
}) {
  return (
    <fieldset disabled={!!error || !online} className="min-w-0 space-y-3">
      {view.approvals
        .filter((a) => a.threadId === current.id)
        .map((request) => (
          <PendingApproval
            key={request.id}
            request={request}
            who={request.agentId ? "Sub-agent" : providerLabel(current.provider)}
          />
        ))}
    </fieldset>
  );
}

export function PairedThreads({
  pair,
  threads,
  openThread,
  openPeer,
}: {
  openPeer?: (id: string) => void;
  pair: ReturnType<typeof useDesktops>;
  threads: Thread[];
  openThread: (id: string) => void;
}) {
  const { state, view, error } = pair;
  const off = state?.peerSharing === "off";
  const [selected, setSelected] = useState({ id: "", visit: 0 });
  const select = (id: string) => openPeer ? openPeer(id) : setSelected((prev) => ({ id, visit: prev.visit + 1 }));
  const current = state?.directory ? undefined : view?.threads.find((t) => t.id === selected.id);
  return (
    <FormPage
      title="Paired desktop threads"
      subtitle="Open a conversation to read messages and answer pending requests."
    >
      {error && <p role="alert">{error}</p>}
      {state?.device && (
        <Owner.Provider key={state.trustId} value={{ device: state.device, trustId: state.trustId! }}>
          <Connection state={state} />
          {!off && state.sharing && !state.directory && state.online && <p className="text-sm text-muted-foreground">
            {state.features.includes("threads/1") ? "For full history and sidebar access, enable thread sharing on the other Mac."
              : "Update both Macs for full history and sidebar access."}
          </p>}
          {off ? (
            <p className="text-sm text-muted-foreground">
              {state.online ? "Thread sharing is off on the owning Mac." : "Thread access is unavailable. Check trust on both Macs."}
            </p>
          ) : view ? (
            <>
              {view.threads
                .filter((t) => t.settledAt == null || view.approvals.some((a) => a.threadId === t.id))
                .map((t) => (
                  <Button
                    key={t.id}
                    variant="outline"
                    className="h-auto whitespace-normal wrap-anywhere"
                    onClick={() => select(t.id)}
                  >
                    {view.projects.find((p) => p.id === t.projectId)?.name} · {t.title} · {t.status}
                  </Button>
                ))}
              {current && (
                <>
                  <OtherThread key={selected.visit} thread={current} />
                  <PairedActions
                    key={current.id}
                    current={current}
                    view={view}
                    error={error}
                    online={state.online && state.peerSharing !== "view"}
                  />
                </>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Remote threads unavailable. Check the connection and compatible versions. No answers will be queued.
            </p>
          )}
        </Owner.Provider>
      )}
      {state?.jobs
        .slice()
        .reverse()
        .sort((a, b) => Number(!!a.closed) - Number(!!b.closed))
        .map((job) => (
          <Card key={job.id} className="gap-2 p-4 text-sm wrap-anywhere">
            <strong>
              {job.title} · {job.status} {job.pending && " · " + job.pending + " pending"}
            </strong>
            <p>
              {state.projects.find((p) => p.id === job.project)?.name ?? job.project} ·{" "}
              {job.device === state.device ? state.url : job.device}
            </p>
            <p>{job.reason}</p>
            <Button
              className="h-auto max-w-full whitespace-normal wrap-anywhere"
              variant="outline"
              disabled={!threads.some((t) => t.id === job.owner)}
              onClick={() => openThread(job.owner)}
            >
              Lead · {threads.find((t) => t.id === job.owner)?.title ?? job.owner}
            </Button>
            {job.thread && job.device === state.device && view?.threads.some((t) => t.id === job.thread) && (
              <Button variant="outline" onClick={() => select(job.thread!)}>
                View worker messages
              </Button>
            )}
            <p>{job.id}</p>
            {job.error && <p role="alert">{job.error}</p>}
            {job.result && (
              <details>
                <summary>Result</summary>
                <p className="whitespace-pre-wrap">{job.result}</p>
              </details>
            )}
            {!job.closed &&
              job.device === state.device &&
              job.status !== "stopped" &&
              (job.pending !== "stop" || job.status === "blocked") && (
                <Button
                  variant="outline"
                  onClick={() => {
                    if (confirm("Cancel " + job.title + " on " + state.url + " and stop its worker when connected?"))
                      void window.nimis.desktop({ op: "cancel", id: job.id }).then(pair.refresh).catch(showError);
                  }}
                >
                  Cancel work
                </Button>
              )}
          </Card>
        ))}
    </FormPage>
  );
}

function Updates({ state }: { state: DesktopState }) {
  const [draftRevision, set] = useState("main");
  const revision = state.rolling?.revision ?? draftRevision;
  const [remote, other] = useState<DesktopUpdate>();
  const [local, here] = useState<DesktopUpdate>();
  const [requested, roll] = useState(false);
  const rolling = !!state.rolling || requested;
  const run = rolling && revision === state.rolling?.revision ? state.rolling : undefined;
  const verified =
    !!run?.commit &&
    remote?.launchId === run.id &&
    remote.boot !== run.boot &&
    remote.info?.running.commit === run.commit &&
    remote.info.state.status === "idle" &&
    !remote.failed;
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    let done = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const get = async (device: string) =>
          (await window.nimis.desktop({ op: "update", device, action: "health" })).update;
        const failures: string[] = [];
        const refresh = async (device: string, render: typeof here) => {
          try {
            const update = await get(device);
            if (!done) render(update);
          } catch (e) {
            if (!done) render(undefined);
            failures.push(errorText(e));
          }
        };
        await Promise.all([refresh(state.id, here), refresh(state.device!, other)]);
        if (!done) fail(failures.join(" · "));
      } finally {
        if (!done) timer = setTimeout(poll, 3500);
      }
    }
    void poll();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [state.device]);
  function panel(device: string, label: string, health?: DesktopUpdate) {
    const info = health?.info;
    if (!info || !health) return <p>{label} · Version unavailable</p>;
    const build = info.state;
    async function act(action: "build" | "launch", target = revision) {
      const warning =
        action === "launch" && build.status === "ready"
          ? "Restart all sessions on " +
            label +
            " into " +
            build.branch +
            " (" +
            build.commit +
            ")?" +
            (build.macSeal ? "\nRelaunch signs this build. Only approve code you trust with Nimis’s permissions." : "")
          : "Build " + target + " on " + label + "? Only build trusted code. Build scripts run with your account.";
      if (!confirm(warning)) return;
      wait(true);
      try {
        await window.nimis.desktop({
          op: "update",
          trustId: state.trustId,
          device,
          action,
          rolling,
          launchId: run?.id,
          revision: target,
          approved: info ?? undefined,
          boot: health?.boot,
        });
      } catch (e) {
        showError(e);
      } finally {
        wait(false);
      }
    }
    const target = rolling && device === state.id ? run?.commit : revision;
    return (
      <section className="space-y-2 border-t pt-3 wrap-anywhere">
        <strong>
          {label} · {info.running.commit}
        </strong>
        <p>
          {build.status}{" "}
          {build.status === "failed"
            ? build.error
            : build.status === "building"
              ? build.step
              : build.status === "ready"
                ? build.branch + " · " + build.subject + " · " + build.commit
                : ""}
        </p>
        {build.status === "ready" && build.macSeal && (
          <p>Relaunch signs this build. Only approve code you trust with Nimis’s permissions.</p>
        )}
        {health.expected && (
          <p>
            {health.failed ??
              (health.expected === info.running.commit
                ? "Verified running version"
                : "Waiting for " + health.expected + ". If startup failed, check the owning desktop for recovery.")}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy || !target || build.status === "building"}
            onClick={() => void act("build", target)}
          >
            Build {target?.slice(0, 16)}
          </Button>
          {build.status === "ready" &&
            (!rolling ||
              (run &&
                health.launchId === run.id &&
                (device === state.id
                  ? verified && build.commit === run.commit
                  : build.branch === run.revision && health.boot === run.boot))) &&
            (build.warning ? (
              <div>
                {build.warning} Review on the owning Mac.
                {run && (
                  <>
                    <p>
                      End this rolling update before continuing independently. Verify the running revision on each Mac
                      after local approval.
                    </p>
                  </>
                )}
              </div>
            ) : (
              <Button disabled={busy} onClick={() => void act("launch")}>
                Approve relaunch
              </Button>
            ))}
          {!rolling && health.previous && health.previous !== info.running.commit && (
            <Button variant="outline" disabled={busy} onClick={() => void act("build", health.previous)}>
              Rebuild previous version
            </Button>
          )}
        </div>
      </section>
    );
  }
  return (
    <details className="space-y-3">
      <summary className="cursor-pointer font-medium">Versions and updates</summary>
      <p>
        Build and approve each desktop separately. Rolling updates wait for the other desktop to return on the approved
        commit.
      </p>
      <Input
        disabled={!!state.rolling}
        aria-label="Branch or full commit"
        value={revision}
        onChange={(e) => set(e.target.value)}
      />
      <label>
        <input type="checkbox" disabled={!!state.rolling} checked={rolling} onChange={(e) => roll(e.target.checked)} />{" "}
        Update both, remote first
      </label>
      {error && <p role="alert">{error}</p>}
      {state.rolling && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void window.nimis
              .desktop({ op: "endRolling", id: state.rolling!.id })
              .then(() => roll(false))
              .catch(showError)
          }
        >
          End rolling update
        </Button>
      )}
      {panel(state.url ? state.device! : "", state.url!, remote)}
      {!rolling || verified ? (
        panel(state.id, "This desktop", local)
      ) : (
        <p>
          This desktop · {local?.info?.running.commit ?? "Version unavailable"} · Waiting for remote health
          confirmation.
        </p>
      )}
    </details>
  );
}
export function DesktopSettings() {
  const { state: s, error, refresh } = useDesktops();
  const [local, here] = useState(""),
    [remote, there] = useState(""),
    [invite, code] = useState<{ value: string; trustId?: string }>(),
    [incoming, paste] = useState(""),
    [manual, enter] = useState<string>(),
    [address, choose] = useState("");
  const [busy, wait] = useState(false);
  async function run(action: DesktopAction) {
    wait(true);
    try {
      const result = await window.nimis.desktop(action);
      if (action.op === "invite") code({ value: result.invite ?? "", trustId: result.trustId });
      if (action.op === "pair" || action.op === "revoke") {
        code(undefined);
        paste("");
      }
      refresh();
    } catch (e) {
      showError(e);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    enter(undefined);
  }, [s?.trustId]);
  if (!s) return <p>{error}</p>;
  const lan = s.lan;
  const own = lan.enabled ? (lan.addresses.includes(address) ? address : lan.addresses[0]) : undefined;
  function configure(enabled: boolean, discovery: boolean) {
    void run({ op: "lan", enabled, discovery });
  }
  return (
    <Card className="mb-4 gap-3 p-4 text-sm">
      <h2 className="font-semibold">Trusted desktop · {s.id.slice(0, 8)}</h2>
      <p>
        Pair only your own Macs. Both can run paid work in all projects. Paired human clients can see private threads,
        answer approvals and update either app.
      </p>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={lan.enabled}
          onChange={(e) => configure(e.target.checked, false)}
        />{" "}
        Allow encrypted LAN connections on port 4781
      </label>
      {lan.enabled && (
        <>
          <label>
            <input
              type="checkbox"
              disabled={busy}
              checked={lan.discovery}
              onChange={(e) => configure(true, e.target.checked)}
            />{" "}
            Advertise and discover desktops with Bonjour
          </label>
          {lan.error && <p role="alert">{lan.error}</p>}
          <label>
            This Mac’s LAN address{" "}
            <select className="w-full border p-2" value={own} onChange={(e) => choose(e.target.value)}>
              {lan.addresses.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          {lan.discovery && <p>Nearby addresses (unverified) · {lan.discovered.join(", ") || "Searching…"}</p>}
          {s.device && (
            <>
              <Input
                placeholder="Other Mac IP:port"
                value={manual ?? lan.manual ?? ""}
                onChange={(e) => enter(e.target.value)}
              />
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run({ op: "lan", enabled: true, discovery: lan.discovery, manual: manual ?? lan.manual })
                }
              >
                Save address
              </Button>
            </>
          )}
        </>
      )}
      {s.device ? (
        <>
          <Connection state={s} />
          {s.sharing && <fieldset className="space-y-2 rounded-lg border p-3" disabled={busy}>
            <legend className="px-1 font-medium">Access to threads on this Mac</legend>
            <p className="text-muted-foreground">Applies to this pairing. Assignment and update permissions stay separate.</p>
            {([
              ["off", "Off", "No thread previews or human decisions from the paired Mac."],
              ["legacy", "Previews and decisions", "Original access to recent messages, questions and approvals."],
              ["view", "View only", "Full history, private assistant, tool calls, queue, diffs and alerts. No decisions."],
              ["control", "View and interact", "Also answer requests, start paid work, run setup, send, steer and stop."],
            ] as const).map(([access, label, detail]) => <label key={access} className="flex cursor-pointer items-start gap-2">
              <input className="mt-1" type="radio" name="thread-access" checked={s.sharing === access}
                onChange={() => void run({ op: "sharing", access, trustId: s.trustId! })} />
              <span>{label}<span className="block text-xs text-muted-foreground">{detail}</span></span>
            </label>)}
          </fieldset>}
          <Updates state={s} key={s.trustId} />
        </>
      ) : (
        <>
          <p>
            Enable LAN on both Macs or enable Remote access with HTTPS Tailscale Serve. Enter both Serve URLs for
            fallback. Leave both blank for LAN only.
          </p>
          <Input
            placeholder="This Mac · https://name.tailnet.ts.net"
            value={local}
            onChange={(e) => here(e.target.value.trim())}
          />
          <Input
            placeholder="Other Mac · https://name.tailnet.ts.net"
            value={remote}
            onChange={(e) => there(e.target.value.trim())}
          />
          {!local && !remote && !own && (
            <p>Enable LAN and choose a private IPv4 address. Check Wi-Fi and the LAN listener.</p>
          )}
          <Button
            disabled={busy || (!local && !remote && !own)}
            onClick={() => void run({ op: "invite", local, remote, address: own })}
          >
            Create one-time invitation
          </Button>
          {s.inviteExpires && (
            <p>Invitation active until {new Date(s.inviteExpires).toLocaleTimeString()}. Cancel to accept another.</p>
          )}
          {s.inviteExpires && invite && invite.trustId === s.trustId ? (
            <>
              <p>Copy privately to your other Mac within ten minutes. Anyone with this invitation could pair.</p>
              <Textarea readOnly value={invite.value} onFocus={(e) => e.target.select()} />
            </>
          ) : (
            <>
              <Textarea
                placeholder="Or paste the other Mac’s invitation"
                value={incoming}
                onChange={(e) => paste(e.target.value)}
              />
              <Button
                disabled={busy || !!s.inviteExpires || !incoming.trim()}
                onClick={() => void run({ op: "pair", invite: incoming, address: own })}
              >
                Trust and pair both Macs
              </Button>
            </>
          )}
        </>
      )}
      {(s.device || s.inviteExpires) && (
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => {
            if (!s.device || confirm("Remove trust? Running tasks may continue. If offline, revoke on both Macs."))
              void run({ op: "revoke", trustId: s.trustId! });
          }}
        >
          {s.device ? "Revoke trust" : "Cancel invitation"}
        </Button>
      )}
    </Card>
  );
}
