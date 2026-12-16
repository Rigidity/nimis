import { useEffect, useState, type ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { replyText, type Thread } from "@shared/types";
import type { DesktopState, DesktopView, DesktopUpdate, DesktopAction } from "@shared/desktop";
import { FormPage } from "./FormParts";
import { DecisionsView } from "./Decisions";
import { Owner, useDecisionOwner } from "./decisionOwner";
import { pendingDecisions, type Hidden } from "./decisionView";
import { showError, errorText } from "./errors";

export function useDesktops(settings = false) {
  const [state, set] = useState<DesktopState>();
  const [view, update] = useState<DesktopView>();
  const [error, failed] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let done = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { state } = await window.nimis.desktop({ op: "state" });
        if (done) return;
        set(state);
        const view =
          !settings && state?.online && state.features.includes("decisions/1")
            ? (await window.nimis.desktop({ op: "view" })).view
            : undefined;
        if (!done) {
          update(view);
          failed("");
        }
      } catch (e) {
        if (!done) {
          failed(errorText(e));
          update(undefined);
        }
      } finally {
        if (!done) timer = setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [revision, settings]);
  return {
    state,
    view,
    error,
    refresh: () => refresh((n) => n + 1),
    decisions: view ? pendingDecisions(view.approvals, view.threads, view.work) : [],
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
  useEffect(() => {
    let done = false;
    void api
      .getEvents(thread.id)
      .then((events) => {
        if (!done)
          set(
            events
              .flatMap(({ event: e }) =>
                e.kind === "user"
                  ? [(e.fromUser ? "You" : "Task") + " · " + e.text]
                  : e.kind === "reply"
                    ? ["Reply · " + replyText(e)]
                    : [],
              )
              .slice(-20),
          );
      })
      .catch(showError);
    return () => {
      done = true;
    };
  }, [thread.id, thread.updatedAt]);
  return (
    <Card className="max-h-80 overflow-auto p-4 text-sm">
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
export function DesktopDecisions({
  pair,
  threads,
  openThread,
  children,
}: {
  pair: ReturnType<typeof useDesktops>;
  threads: Thread[];
  openThread: (id: string) => void;
  children: ReactNode;
}) {
  const { state, view, decisions, error } = pair;
  const [hidden, hide] = useState<Hidden>({});
  const [selected, select] = useState("");
  const current = view?.threads.find((t) => t.id === selected);
  function list(all: Thread[], open: (id: string) => void) {
    const active = all.filter((t) => t.settledAt == null);
    return (
      <details>
        <summary className="cursor-pointer text-sm">Threads ({active.length})</summary>
        {active.map((t) => (
          <button
            key={t.id}
            className="block w-full border-b py-3 text-left text-sm wrap-anywhere hover:text-primary"
            onClick={() => open(t.id)}
          >
            {t.title} · {t.status}
          </button>
        ))}
      </details>
    );
  }
  return (
    <FormPage
      title="Decisions"
      subtitle="Answer here or open the thread. Dismissing a question form skips it for the agent. Work and follow-up cards hide only on this device."
    >
      {state?.device && (
        <>
          <h2 className="font-semibold">This desktop · {state.id.slice(0, 8)}</h2>
          {list(threads, openThread)}
        </>
      )}
      {children}
      {error && <p role="alert">{error}</p>}
      {state?.device && (
        <Owner.Provider key={state.device} value={state.device}>
          <Connection state={state} />
          {view ? (
            <>
              {list(view.threads, select)}
              {current && <OtherThread key={current.id} thread={current} />}
              <DecisionsView
                decisions={decisions}
                projects={view.projects}
                openThread={select}
                hidden={hidden}
                setHidden={hide}
                trackedWorkError={error}
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Remote decisions unavailable. Check the connection and compatible versions. No answers will be queued.
            </p>
          )}
        </Owner.Provider>
      )}
      {state?.jobs.map((job) => (
        <Card key={job.id} className="gap-2 p-4 text-sm wrap-anywhere">
          <strong>
            Remote work · {job.status} {job.pending && " · " + job.pending + " pending"}
          </strong>
          <p>{job.reason}</p>
          <p>{job.id}</p>
          {job.error && <p role="alert">{job.error}</p>}
          {job.result && (
            <details>
              <summary>Result</summary>
              <p className="whitespace-pre-wrap">{job.result}</p>
            </details>
          )}
          {job.status !== "stopped" && job.pending !== "stop" && (
            <Button
              variant="outline"
              onClick={() => {
                if (confirm("Cancel delivery and stop this worker when connected?"))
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
  const [revision, set] = useState("main");
  const [remote, other] = useState<DesktopUpdate>();
  const [local, here] = useState<DesktopUpdate>();
  const [rolling, roll] = useState(false);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    let done = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const get = async (device: string) => (await window.nimis.desktop({ op: "update", device, action: "health" })).update;
        const [near, far] = await Promise.all([get(state.id), get(state.device!)]);
        if (!done) {
          here(near);
          other(far);
          fail("");
        }
      } catch (e) {
        if (!done) {
          other(undefined);
          fail(errorText(e));
        }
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
          ? "Restart all sessions on " + label + " into " + build.commit + "?"
          : "Build " + target + " on " + label + "? Only build trusted code. Build scripts run with your account.";
      if (!confirm(warning)) return;
      wait(true);
      try {
        await window.nimis.desktop({ op: "update", device, action, revision: target, approved: info ?? undefined, boot: health?.boot });
      } catch (e) {
        showError(e);
      } finally {
        wait(false);
      }
    }
    const target = rolling && device === state.id ? remote?.expected : revision;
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
                ? build.subject + " · " + build.commit
                : ""}
        </p>
        {health.expected && (
          <p>
            {health.failed ??
              (health.expected === info.running.commit
                ? "Verified running version"
                : "Waiting for " + health.expected + ". If startup failed, check the owning desktop for recovery.")}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy || !target || build.status === "building"} onClick={() => void act("build", target)}>
            Build {target?.slice(0, 16)}
          </Button>
          {build.status === "ready" &&
            (!rolling || device !== state.id || build.commit === remote?.expected) &&
            (build.warning ? (
              <p>{build.warning} Review locally.</p>
            ) : (
              <Button disabled={busy} onClick={() => void act("launch")}>
                Approve relaunch
              </Button>
            ))}
          {health.previous && health.previous !== info.running.commit && (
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
      <p>Build and approve each desktop separately. Rolling updates wait for the other desktop to return on the approved commit.</p>
      <Input aria-label="Branch or full commit" value={revision} onChange={(e) => set(e.target.value)} />
      <label>
        <input type="checkbox" checked={rolling} onChange={(e) => roll(e.target.checked)} /> Update both, remote first
      </label>
      {error && <p role="alert">{error}</p>}
      {panel(state.url ? state.device! : "", state.url!, remote)}
      {!rolling || (remote?.expected && remote.expected === remote.info?.running.commit && !remote.failed) ? (
        panel(state.id, "This desktop", local)
      ) : (
        <p>Waiting for remote health confirmation.</p>
      )}
    </details>
  );
}
export function DesktopSettings() {
  const { state: s, error, refresh } = useDesktops(true);
  const [local, here] = useState(""),
    [remote, there] = useState(""),
    [invite, code] = useState(""),
    [incoming, paste] = useState(""),
    [manual, enter] = useState<string>(),
    [address, choose] = useState("");
  const [busy, wait] = useState(false);
  async function run(action: DesktopAction) {
    wait(true);
    try {
      const result = await window.nimis.desktop(action);
      code(result.invite ?? "");
      paste("");
      refresh();
    } catch (e) {
      showError(e);
    } finally {
      wait(false);
    }
  }
  if (!s) return <p>{error}</p>;
  const lan = s.lan;
  const own = address || lan.addresses[0];
  function configure(enabled: boolean, discovery: boolean) {
    void run({ op: "lan", enabled, discovery, manual: manual ?? lan.manual });
  }
  return (
    <Card className="mb-4 gap-3 p-4 text-sm">
      <h2 className="font-semibold">Trusted desktop · {s.id.slice(0, 8)}</h2>
      <p>
        Pair only your own Macs. Both can run paid work in all projects. Paired human clients can see private threads, answer approvals and
        update either app.
      </p>
      <label>
        <input type="checkbox" disabled={busy} checked={lan.enabled} onChange={(e) => configure(e.target.checked, false)} /> Allow encrypted
        LAN connections on port 4781
      </label>
      {lan.enabled && (
        <>
          <label>
            <input type="checkbox" disabled={busy} checked={lan.discovery} onChange={(e) => configure(true, e.target.checked)} /> Advertise
            and discover desktops with Bonjour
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
              <Input placeholder="Other Mac IP:port" value={manual ?? lan.manual ?? ""} onChange={(e) => enter(e.target.value)} />
              <Button variant="outline" disabled={busy} onClick={() => configure(true, lan.discovery)}>
                Save address
              </Button>
            </>
          )}
        </>
      )}
      {s.device ? (
        <>
          <Connection state={s} />
          <Updates state={s} key={s.device} />
        </>
      ) : (
        <>
          <p>
            Enable LAN on both Macs or enable Remote access with HTTPS Tailscale Serve. Enter both Serve URLs for fallback. Leave both blank
            for LAN only.
          </p>
          <Input placeholder="This Mac · https://name.tailnet.ts.net" value={local} onChange={(e) => here(e.target.value.trim())} />
          <Input placeholder="Other Mac · https://name.tailnet.ts.net" value={remote} onChange={(e) => there(e.target.value.trim())} />
          <Button disabled={busy} onClick={() => void run({ op: "invite", local, remote, address: own })}>
            Create one-time invitation
          </Button>
          {invite ? (
            <>
              <p>Copy privately to your other Mac within ten minutes. Anyone with this invitation could pair.</p>
              <Textarea readOnly value={invite} onFocus={(e) => e.target.select()} />
            </>
          ) : (
            <>
              <Textarea placeholder="Or paste the other Mac’s invitation" value={incoming} onChange={(e) => paste(e.target.value)} />
              <Button disabled={busy || !incoming.trim()} onClick={() => void run({ op: "pair", invite: incoming, address: own })}>
                Trust and pair both Macs
              </Button>
            </>
          )}
        </>
      )}
      {(s.device || invite) && (
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => {
            if (confirm("Remove trust? Running tasks may continue. If offline, revoke on both Macs.")) void run({ op: "revoke" });
          }}
        >
          Revoke trust
        </Button>
      )}
    </Card>
  );
}
