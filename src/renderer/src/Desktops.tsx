import { useEffect, useMemo, useRef, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { replyText, type StoredEvent, type Thread } from "@shared/types";
import { unreadMessages } from "@shared/unreadMessages";
import { desktopName, heldDirectories, withDirectories, type DesktopState, type DesktopView, type DesktopUpdate, type DesktopAction, type DesktopDirectory } from "@shared/desktop";
import { FormPage } from "./FormParts";
import { PendingApproval } from "./Timeline";
import { signsBuild } from "@shared/packageSeal";
import { providerLabel } from "@shared/providers";
import { Owner, useDecisionOwner } from "./decisionOwner";
import { showError, errorText } from "./errors";
import { reconcilePeers, submissionOwner, submissions } from "./dashboard/submissions";
import { keepUnchanged } from "./keepUnchanged";
import { ThreadPin } from "./ThreadPin";
import { threadPinKey, type useLayout, awaitingDirectory, needsLimitedView, peerStatus, remoteClient } from "./sidebarLayout";

/**
 * A basic-sharing Mac's thread list. No `view` means fetching it failed; `stale` disables answering;
 * `at` is when its last fetch was requested.
 */
export type LimitedView = { view?: Omit<DesktopView, "work">; stale: boolean; at: number };
type LimitedEntry = LimitedView & { key: string };

const limitedKey = (p: DesktopState) => [p.device, p.peerSharing].join("/");
/** How often a folded section's list refreshes, so its header's pending count stays current. */
export const FOLDED_REFRESH_MS = 30_000;
/** A fetch still unanswered after this is given up on, so a request that never returns can't freeze a Mac's list. */
export const FETCH_GIVE_UP_MS = 30_000;

/**
 * Saves one Mac's fetch. A failed fetch keeps the last list for the same sharing level, marked stale. An
 * answer to an older request than the saved list's (a fetch given up on that answered late) is ignored.
 */
export function mergeLimited(old: Record<string, LimitedEntry>, p: DesktopState, fetched: LimitedView["view"] | undefined, at: number) {
  const key = limitedKey(p);
  const last = old[p.trustId!]?.key === key ? old[p.trustId!] : undefined;
  if (last && last.at > at) return old;
  return { ...old, [p.trustId!]: fetched ? { key, view: keepUnchanged(last?.view, fetched), stale: false, at } : { key, view: last?.view, stale: true, at } };
}

/**
 * The Macs to fetch now: each basic one not already being fetched (`busy` maps them to when they started),
 * when its section is unfolded, it holds the open thread, or its folded list is older than FOLDED_REFRESH_MS.
 */
export function limitedTargets(state: DesktopState, folded: string[], open: string | undefined, busy: Map<string, number>,
  fetchedAt: Map<string, number>, now: number) {
  return (state.peers ?? []).filter((p) => {
    const id = p.trustId!;
    if (!needsLimitedView(p) || now - (busy.get(id) ?? -Infinity) < FETCH_GIVE_UP_MS) return false;
    return id === open || !folded.includes(id) || now - (fetchedAt.get(id) ?? 0) >= FOLDED_REFRESH_MS;
  });
}

/**
 * Marks the saved list of each Mac that no longer needs one (offline, not sharing, or now listing its full
 * directory) as stale, so it can't look current again until refetched.
 */
export function pruneLimited(old: Record<string, LimitedEntry>, state: DesktopState | undefined) {
  const live = new Set((state?.peers ?? []).filter(needsLimitedView).map((p) => p.trustId!));
  let next = old;
  for (const [id, entry] of Object.entries(old))
    if (!live.has(id) && !entry.stale) next = { ...next, [id]: { ...entry, stale: true } };
  return next;
}

/** The lists that still match the latest state. A failing state poll marks them all stale. */
export function currentLimited(state: DesktopState | undefined, saved: Record<string, LimitedEntry>, failing: boolean) {
  const result: Record<string, LimitedView> = {};
  for (const p of state?.peers ?? []) {
    const entry = needsLimitedView(p) ? saved[p.trustId!] : undefined;
    if (entry?.key === limitedKey(p)) result[p.trustId!] = { view: entry.view, stale: entry.stale || failing, at: entry.at };
  }
  return result;
}

/**
 * Polls linked Macs. Given the sidebar's folded Mac sections and the open thread's Mac, it also fetches
 * basic thread lists (see limitedTargets) every 5 seconds while the window is visible, each Mac on its own
 * so a slow one holds up neither the others nor the state everything else shows. It fetches straight
 * away when the window shows again or the folded Macs or open thread change. Done means unmounted: a
 * refresh never drops a fetch's result.
 */
export function useDesktops(sidebar: { folded: string[]; open?: string; thread?: string }) {
  const [state, set] = useState<DesktopState>();
  const [views, setViews] = useState<Record<string, LimitedEntry>>({});
  const [error, failed] = useState("");
  const [revision, refresh] = useState(0);
  const latest = useRef<DesktopState>(undefined);
  useEffect(() => {
    let done = false,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const had = latest.current;
        const before = submissions();
        const checkingReceipts = before.some(a => a.status !== "sending" && submissionOwner(a));
        const response = await window.nimis.desktop({ op: "state", have: heldDirectories(had), ...(checkingReceipts && { checkingReceipts }) });
        if (done) return;
        // Usually nothing changed, and then nothing needs drawing again.
        const state = keepUnchanged(had, withDirectories(had, response.state));
        latest.current = state;
        set(state);
        reconcilePeers(before, had, state);
        setViews((old) => pruneLimited(old, state));
        failed("");
      } catch (e) {
        if (!done) failed(errorText(e));
      } finally {
        if (!done) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [revision]);
  const target = useRef(sidebar);
  target.current = sidebar;
  const busy = useRef(new Map<string, number>());
  const fetchedAt = useRef(new Map<string, number>());
  const tick = useRef(() => {});
  useEffect(() => {
    let done = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      clearTimeout(timer);
      timer = setTimeout(run, latest.current ? 5000 : 250);
      const state = latest.current, wanted = target.current;
      if (!state || document.hidden) return;
      for (const p of limitedTargets(state, wanted.folded, wanted.open, busy.current, fetchedAt.current, Date.now())) {
        const id = p.trustId!;
        // A list answers for when it was requested, so a thread opened meanwhile waits for the next one.
        const started = Date.now();
        busy.current.set(id, started);
        void window.nimis
          .desktop({ op: "view", device: p.device!, trustId: id })
          .then((r) => r.view, () => undefined)
          .then((view) => {
            if (busy.current.get(id) === started) busy.current.delete(id);
            if (started > (fetchedAt.current.get(id) ?? 0)) fetchedAt.current.set(id, started);
            if (!done) setViews((old) => mergeLimited(old, p, view, started));
          });
      }
    };
    tick.current = run;
    run();
    document.addEventListener("visibilitychange", run);
    return () => {
      done = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
      tick.current = () => {};
    };
  }, []);
  // Opening a thread fetches its Mac's list at once, so a just-assigned worker shows up quickly.
  const wantedKey = [sidebar.folded.slice().sort().join("\n"), sidebar.open, sidebar.thread].join("|");
  useEffect(() => tick.current(), [wantedKey]);
  const limitedViews = useMemo(() => currentLimited(state, views, !!error), [state, views, error]);
  return { state, limited: limitedViews, error, refresh: () => refresh((n) => n + 1) };
}

function Connection({ state }: { state: DesktopState }) {
  return (
    <p className="wrap-anywhere font-medium">
      {state.name ? desktopName(state) : state.url} · {state.online ? state.path : "Offline"} {state.error}
    </p>
  );
}

/** A thread's latest messages, a line each. */
export function limitedRows(events: StoredEvent[]): string[] {
  const unread = unreadMessages(events);
  return events
    .flatMap(({ event: e }) => {
      if (e.kind === "user") {
        const mark = e.uuid && unread.get(e.uuid);
        return [(e.fromUser ? "You" : "Task") + (mark ? ` · Not read${mark.resent ? ", sent again" : ""}` : "") + " · " + e.text];
      }
      if (e.kind === "error") return ["Error · " + e.text];
      if (e.kind !== "reply") return [];
      const text = replyText(e);
      return text.trim() ? [(e.agent ? "Sub-agent" : "Reply") + " · " + text] : [];
    })
    .slice(-20);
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
          set(limitedRows(events));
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
    <Card className="gap-2 p-4 text-sm">
      {failed && <Button variant="outline" onClick={() => reload((n) => n + 1)}>Messages unavailable · Retry</Button>}
      <p className="text-muted-foreground">Latest 20 messages</p>
      {messages.map((text, i) => (
        <p key={i} className="whitespace-pre-wrap wrap-anywhere">
          {text}
        </p>
      ))}
    </Card>
  );
}

export function PairedActions({ current, view, disabled }: { current: Thread; view: Pick<DesktopView, "approvals">; disabled: boolean }) {
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-3">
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

/** A thread's project name for a label. An assistant home's name is private and never labels anything. */
const projectName = (view: Pick<DesktopView, "projects">, thread: Thread) =>
  view.projects.find((p) => p.id === thread.projectId && !p.assistant)?.name;

/** A thread on a Mac that shares only the basic level: its latest messages and pending approvals. */
export function LimitedThread({ state, view, stale, thread }: {
  state: DesktopState;
  view: NonNullable<LimitedView["view"]>;
  stale: boolean;
  thread: Thread;
}) {
  const project = projectName(view, thread);
  return (
    <FormPage title={thread.title} subtitle={[desktopName(state), project, thread.status].filter(Boolean).join(" · ")}>
      <p className="text-sm text-muted-foreground">{peerStatus(state, { view, stale })}</p>
      <Owner.Provider value={{ device: state.device!, trustId: state.trustId! }}>
        <OtherThread thread={thread} />
        {state.peerSharing === "view" && <p className="text-sm text-muted-foreground">View only. Answer requests on the owning computer.</p>}
        <PairedActions current={thread} view={view} disabled={stale || state.peerSharing === "view"} />
      </Owner.Provider>
    </FormPage>
  );
}

/** Work this Mac's threads assigned to linked Macs, newest first with open work above closed. */
export function DesktopWork({ state, threads, refresh, openThread, openPeer }: {
  state: DesktopState;
  threads: Thread[];
  refresh: () => void;
  openThread: (id: string) => void;
  openPeer: (id: string, trustId: string) => void;
}) {
  if (!state.jobs.length) return null;
  return (
    <section className="space-y-3 border-t pt-3">
      <h3 className="font-medium">Desktop work</h3>
      {state.jobs
        .slice()
        .reverse()
        .sort((a, b) => Number(!!a.closed) - Number(!!b.closed))
        .map((job) => {
          const peer = state.peers?.find((p) => p.device === job.device);
          const where = peer ? desktopName(peer) : job.device;
          const lead = threads.find((t) => t.id === job.owner);
          return (
            <Card key={job.id} className="gap-2 p-4 text-sm wrap-anywhere">
              <strong>
                {job.title} · {job.status} {job.pending && " · " + job.pending + " pending"}
              </strong>
              <p>
                {(peer ?? state).projects.find((p) => p.id === job.project)?.name ?? job.project} · {where}
              </p>
              <p>{job.reason}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  className="h-auto max-w-full whitespace-normal wrap-anywhere"
                  variant="outline"
                  disabled={!lead}
                  onClick={() => openThread(job.owner)}
                >
                  Lead · {lead?.title ?? job.owner}
                </Button>
                {job.thread && peer && (peer.directory || needsLimitedView(peer)) && (
                  <Button variant="outline" onClick={() => openPeer(job.thread!, peer.trustId!)}>
                    View worker
                  </Button>
                )}
                {!job.closed && peer && job.status !== "stopped" && (job.pending !== "stop" || job.status === "blocked") && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      if (confirm("Cancel " + job.title + " on " + where + " and stop its worker when connected?"))
                        void window.nimis.desktop({ op: "cancel", id: job.id }).then(refresh).catch(showError);
                    }}
                  >
                    Cancel work
                  </Button>
                )}
              </div>
              <p className="text-muted-foreground">{job.id}</p>
              {job.error && <p role="alert">{job.error}</p>}
              {job.result && (
                <details>
                  <summary>Result</summary>
                  <p className="whitespace-pre-wrap">{job.result}</p>
                </details>
              )}
            </Card>
          );
        })}
    </section>
  );
}

function Updates({ state, showLocal }: { state: DesktopState; showLocal: boolean }) {
  const [draftRevision, set] = useState("main");
  const advancing = state.rolling && state.rolling.device !== state.device;
  const revision = (advancing ? state.rolling?.commit : state.rolling?.revision) ?? draftRevision;
  const [remote, other] = useState<DesktopUpdate>();
  const [local, here] = useState<DesktopUpdate>();
  const [requested, roll] = useState(false);
  const rolling = !!state.rolling || requested;
  const run = advancing ? undefined : state.rolling;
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
        await Promise.all([showLocal && refresh(state.id, here), refresh(state.device!, other)]);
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
  }, [state.device, state.id, showLocal]);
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
            (signsBuild(build.macSeal) ? "\nRelaunch signs this build. Only approve code you trust with Nimis’s permissions." : "")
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
          launchId: state.rolling?.id,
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
        {build.status === "ready" && signsBuild(build.macSeal) && (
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
            disabled={busy || !target || build.status === "building" || (!!advancing && !state.rolling?.commit)}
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
                {build.warning} Review on the owning computer.
                {run && (
                  <>
                    <p>
                      End this rolling update before continuing independently. Verify the running revision on each computer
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
        Rolling update · remote computers first
      </label>
      {error && <p role="alert">{error}</p>}
      {state.rolling && !advancing && (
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
      {advancing && <p>After the previous computer restarts on the approved commit, build that commit here to continue the rollout.</p>}
      {panel(state.device!, desktopName(state), remote)}
      {!showLocal ? null : !rolling || verified ? (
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
export type DesktopPoll = Pick<ReturnType<typeof useDesktops>, "state" | "error" | "refresh">;
export function DesktopSettings({ pair, threads, openThread, openPeer }: {
  pair: DesktopPoll;
  threads: Thread[];
  openThread: (id: string) => void;
  openPeer: (id: string, trustId: string) => void;
}) {
  const { state: s, error, refresh } = pair;
  const [local, here] = useState(""),
    [remote, there] = useState(""),
    [invite, code] = useState<{ value: string; trustId?: string }>(),
    [incoming, paste] = useState(""),
    [address, choose] = useState("");
  const [busy, wait] = useState(false);
  async function run(action: DesktopAction, onSuccess?: () => void) {
    wait(true);
    try {
      const result = await window.nimis.desktop(action);
      if (action.op === "invite") code({ value: result.invite ?? "", trustId: result.trustId });
      if (action.op === "pair" || action.op === "revoke") {
        code(undefined);
        paste("");
      }
      refresh();
      onSuccess?.();
    } catch (e) {
      showError(e);
    } finally {
      wait(false);
    }
  }
  if (!s) return <p>{error}</p>;
  const work = <DesktopWork state={s} threads={threads} refresh={refresh} openThread={openThread} openPeer={openPeer} />;
  if (remoteClient(s)) return (
    <Card data-setting="Linked computers" className="gap-3 p-4 text-sm">
      <p>Manage linked computers in the desktop app.</p>
      {work}
    </Card>
  );
  const lan = s.lan;
  const localPanel = s.rolling?.device ?? s.peers?.find(p => p.online)?.device ?? s.device;
  const own = lan.enabled ? (lan.addresses.includes(address) ? address : lan.addresses[0]) : undefined;
  function configure(enabled: boolean, discovery: boolean) {
    void run({ op: "lan", enabled, discovery });
  }
  return (
    <Card data-setting="Linked computers" className="gap-3 p-4 text-sm">
      <p className="wrap-anywhere">This computer · {s.localName} · {s.id.slice(0, 8)}</p>
      {!!s.checkRemovals?.length && <p role="alert">This computer was removed. Check these removals on a remaining computer and repeat any that didn’t sync before linking again. {s.checkRemovals.join(", ")}</p>}
      {s.migrated && <p>Your existing pair upgraded automatically to full mutual access, replacing any earlier limits.</p>}
      {s.device && !s.group && <p>Legacy pairing · {s.sharing}. When both computers update, all limits automatically change to full mutual access. Remove this pairing first to prevent that.</p>}
      {s.device && !s.group && !s.online && <p>If the other computer removed this pairing while disconnected or during an update, remove it here too. Use a fresh code to link again.</p>}
      {s.peers?.map(p => <DeviceRow key={p.trustId} state={p} showLocal={p.device === localPanel} busy={busy} run={run} />)}
      {s.device && s.group && <p className="text-muted-foreground">An offline computer's threads return when it reconnects. Disconnected computers may still work together until removal reaches them. If another computer was removed while offline, check its changes here. You may need to repeat a removal or approve a link again.</p>}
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
            This computer’s LAN address{" "}
            <select className="w-full border p-2" value={own} onChange={(e) => choose(e.target.value)}>
              {lan.addresses.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          {lan.discovery && <p>Nearby addresses (unverified) · {lan.discovered.join(", ") || "Searching…"}</p>}
        </>
      )}
      {(s.group || !s.device) && <section className="space-y-3 border-t pt-3">
        <h3 className="font-medium">Link a computer</h3>
        <p>Only link computers you own. Every linked computer can read every thread except those you hide from other computers (right-click one, or use Hide threads from other computers below), open images and text files on this one, answer approvals, run paid work and setup scripts, update apps, and add or remove computers.</p>
        {s.pending ? <>
          <p className="wrap-anywhere"><strong>{s.pending.name}</strong> wants to join. Confirm only if the new computer shows this fingerprint.</p>
          <code className="block select-all">{s.pending.fingerprint.slice(0, 16)}</code>
          <Button disabled={busy} onClick={() => void run({ op: "approve", fingerprint: s.pending!.fingerprint })}>
            Confirm and grant full access
          </Button>
        </> : s.joining ? <>
          <p>Confirm on the inviting computer. Check that both fingerprints match.</p>
          <code className="block select-all">{s.joining.slice(0, 16)}</code>
        </> : s.inviteExpires ? <>
          <p>Transfer this code privately to the new computer. Return here to confirm.</p>
          {invite && invite.trustId === s.inviteId
            ? <Textarea aria-label="One-time code" className="max-h-24 break-all" readOnly value={invite.value} onFocus={e => e.target.select()} />
            : <p>Cancel and create a new code if you lost the original.</p>}
        </> : <>
          <p>Enable LAN on both computers. For Tailscale or fallback, enable Remote access on both and enter both HTTPS Serve origins.</p>
          <Input placeholder="This computer · https://name.tailnet.ts.net" value={local} onChange={e => here(e.target.value.trim())} />
          <Input placeholder="New computer · https://name.tailnet.ts.net" value={remote} onChange={e => there(e.target.value.trim())} />
          <Button disabled={busy || (!local && !remote && !own)} onClick={() => void run({ op: "invite", local, remote, address: own })}>
            Create one-time code
          </Button>
          {!s.device && <>
            {s.group && <p>Joining another group replaces this empty group and stops sharing its removal records. Use a fresh code to link again.</p>}
            <Textarea placeholder="Or paste the code from a linked computer" value={incoming} onChange={e => paste(e.target.value)} />
            <Button variant="outline" disabled={busy || !incoming.trim()} onClick={() => void run({ op: "pair", invite: incoming, address: own })}>
              Request full mutual access
            </Button>
          </>}
        </>}
        {s.inviteExpires && <div className="flex flex-wrap items-center gap-2">
          <span>Expires at {new Date(s.inviteExpires).toLocaleTimeString()}</span>
          <Button variant="outline" disabled={busy} onClick={() => void run({ op: "revoke", trustId: s.inviteId! })}>Cancel link</Button>
        </div>}
      </section>}
      {work}
    </Card>
  );
}

function DeviceRow({ state, showLocal, busy, run }: { state: DesktopState; showLocal: boolean; busy: boolean; run: (a: DesktopAction, onSuccess?: () => void) => Promise<void> }) {
  const [manual, edit] = useState<string>();
  const trustId = state.trustId!;
  const name = desktopName(state);
  return <section className="space-y-3 rounded-lg border p-3">
    <Connection state={state} />
    {state.group && <p className="text-muted-foreground">Full mutual access</p>}
    {state.lan.enabled && <Input disabled={busy} aria-label={"LAN address for " + name} placeholder="Optional private IP:port"
      value={manual ?? state.lan.manual ?? ""} onChange={e => edit(e.target.value)} />}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={busy} onClick={() => void run({ op: "reconnect", trustId, manual }, () => edit(undefined))}>
        {manual === undefined ? "Reconnect" : "Save and reconnect"}
      </Button>
      <Button variant="destructive" disabled={busy} onClick={() => {
        const warning = state.group
          ? "Remove " + name + " from all linked computers? Offline devices learn on reconnect. Running work and copied data may remain. Rejoining requires a new code."
          : "Remove the legacy pairing with " + name + "? If the other computer is disconnected, remove the pairing there too.";
        if (confirm(warning))
          void run({ op: "revoke", trustId });
      }}>Remove</Button>
    </div>
    {state.rolling?.completed?.includes(state.device!) ? <p>Verified on this rollout.</p> : <Updates state={state} showLocal={showLocal} />}
  </section>;
}

/** The sidebar rows of a Mac that shares only the basic level: open threads and those awaiting an answer. */
export function LimitedRows({ view, selected, open, layout, mac }: {
  layout: ReturnType<typeof useLayout>;
  mac: string;
  view: NonNullable<LimitedView["view"]>;
  selected: string | null;
  open: (id: string) => void;
}) {
  const rows = view.threads.filter((t) => t.settledAt == null || view.approvals.some((a) => a.threadId === t.id));
  const canPin = (t: Thread) => !t.assistant && t.settledAt == null && t.snoozedUntil == null;
  const pinned = (t: Thread) => canPin(t) && !!layout.flags[threadPinKey(mac, t.id)];
  rows.sort((a, b) => Number(pinned(b)) - Number(pinned(a)));
  if (!rows.length) return <p className="px-2 py-1 text-xs text-muted-foreground">No open threads</p>;
  return (
    <div className="grid gap-0.5 py-0.5">
      {rows.map((t) => {
        const pending = view.approvals.filter((a) => a.threadId === t.id).length;
        const project = projectName(view, t);
        return (
          <div key={t.id} className="group/row flex min-w-0 items-center">
            <button aria-current={selected === t.id ? "page" : undefined} onClick={() => open(t.id)}
              className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-sidebar-accent aria-[current=page]:bg-sidebar-accent">
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              {project && <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{project}</span>}
              {pending ? <span className="shrink-0 text-xs text-warning">{pending} pending</span>
                : t.status !== "idle" && <span className="shrink-0 text-xs text-muted-foreground">{t.status.replace(/-/g, " ")}</span>}
            </button>
            {canPin(t) && <ThreadPin pinned={pinned(t)}
              toggle={() => layout.flag(threadPinKey(mac, t.id), !pinned(t))} />}
          </div>
        );
      })}
    </div>
  );
}

/** What a linked Mac's sidebar section shows besides a full directory: its status, basic rows, or that they're loading. */
export function MacStatus({ state, limited, folded, selected, open, layout }: {
  layout: ReturnType<typeof useLayout>;
  state: DesktopState;
  limited?: LimitedView;
  folded: boolean;
  selected: string | null;
  open: (id: string) => void;
}) {
  const status = peerStatus(state, limited);
  return (
    <>
      {status && <p className="px-2 pb-1 text-xs text-muted-foreground wrap-anywhere">{status}</p>}
      {!folded && (limited?.view ? <LimitedRows layout={layout} mac={state.trustId!} view={limited.view} selected={selected} open={open} />
        : !limited && needsLimitedView(state) && <p className="px-2 py-1 text-xs text-muted-foreground">Loading threads…</p>)}
    </>
  );
}

export type PeerRoute =
  | { kind: "full"; peer: DesktopState; directory: NonNullable<DesktopState["directory"]> }
  | { kind: "limited"; peer: DesktopState; view: NonNullable<LimitedView["view"]>; stale: boolean; thread: Thread }
  | { kind: "loading" | "unavailable" };

/**
 * How to show a linked Mac's thread: its full conversation, the basic page, a wait for either, or unavailable.
 * A thread missing from a list fetched before it was opened (`openedAt`), such as a just-assigned worker,
 * waits for the next list. Before the first state poll it waits too, unless that poll failed.
 * `last` is what the open thread's Mac shared last. It keeps the page while that Mac can't be reached, but
 * not once it shares nothing or is unlinked.
 */
export function peerRoute(poll: { state?: DesktopState; error: string; limited: Record<string, LimitedView> },
  open: { trustId: string; id: string; create?: boolean }, openedAt: number, last?: { trustId: string; directory: DesktopDirectory }): PeerRoute {
  if (!poll.state) return { kind: poll.error ? "unavailable" : "loading" };
  const peer = poll.state.peers?.find((p) => p.trustId === open.trustId);
  if (!peer) return { kind: "unavailable" };
  if (peer.directory) return { kind: "full", peer, directory: peer.directory };
  const waits = awaitingDirectory(peer);
  if (last?.trustId === open.trustId && (waits || !peer.online) && peer.peerSharing !== "off") return { kind: "full", peer, directory: last.directory };
  if (waits) return { kind: "loading" };
  if (open.create) return { kind: "unavailable" };
  const limited = poll.limited[open.trustId];
  const thread = limited?.view?.threads.find((t) => t.id === open.id);
  if (thread) return { kind: "limited", peer, view: limited!.view!, stale: limited!.stale, thread };
  const waiting = limited ? limited.at < openedAt : needsLimitedView(peer);
  return waiting ? { kind: "loading" } : { kind: "unavailable" };
}
