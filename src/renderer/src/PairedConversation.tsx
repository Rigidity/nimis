// A linked computer's thread when that computer runs a version of Nimis from before PAIRED_CALLS_FEATURE. Newer
// ones get this computer's own thread page (see PairedThread.tsx), so changes to that don't need repeating here.
// RunOn, sharedProject and PeerView are for both.

import { operationId } from "@/operationId";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import { toast } from "sonner";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { pickedTurn, TurnOptions, turnScope, turnTime } from "./turnChanges";
import type { DesktopConversation, DesktopDirectory, DesktopRequest, DesktopResponse, DesktopState } from "@shared/desktop";
import {
  checkCommand,
  hasQueueActions,
  isBusy,
  isSlashCommand,
  type Settings,
  type Thread,
  isSettingUp,
  NO_PROJECT,
  type Project,
  type StoredEvent,
  type ThreadQueue,
  type FileChange,
  turnSource,
  type TurnChanges,
  queueHeld,
  USER_PAUSE,
} from "@shared/types";
import { changeScope } from "./changeRefresh";
import { providerLabel, providerOfModel } from "@shared/providers";
import { ThreadNavContext } from "./ThreadRefs";
import { LinksContext } from "./Links";
import { Owner } from "./decisionOwner";
import { errorText, showError } from "./errors";
import { machineName } from "./pairedApi";
import { pairedId } from "./pairedId";
import { type DraftStore, newThreadDraftKey, threadDraftKey, useDraft } from "./drafts";
import { PairedSettings } from "./PendingSettings";
import { Timeline } from "./Timeline";
import { ALTERNATIVE_KEYS, preferredAction, primaryShortcuts, runningActions } from "./composerActions";
import { touchScreen } from "./narrow";
import { shouldSubmitOnEnter } from "./promptEnter";
import { queueHint } from "./queueView";
import { resumeWaitText } from "./status";
import { tellIfGone } from "./threadActions";
import { useWindowFocused } from "./alerts";
import { queuedResends } from "./timelineItems";

/** `create` starts a thread in the project `id`, or with `fork`, a fork of a thread there. `at` and `request` are as in App's View. */
export type PeerView = {
  kind: "peer"; from?: "dashboard" | "build-slots"; trustId: string; id: string; create?: boolean;
  at?: import("./Timeline").MessageFocus; fork?: { threadId: string; seq: number }; request?: number;
};

// Names and checkout paths aren't repository identities. Ambiguous clones
// remain separate so there's never a guessed destination for new work.
export function sharedProject(project: Project, local: Project[], remote: Project[]) {
  if (project.id === NO_PROJECT) return remote.find((p) => p.id === NO_PROJECT);
  if (!project.githubRepo || project.assistant) return;
  const same = (p: Project) => !p.assistant && p.githubRepo?.toLowerCase() === project.githubRepo!.toLowerCase();
  const candidates = remote.filter(same);
  if (candidates.length === 1 && local.filter(same).length === 1) return candidates[0];
}

type LiveStatus = Pick<Thread, "id" | "status" | "attentionAt">;

export function RunOn({
  peers, trustId,
  local,
  localId,
  remoteId,
  here,
  there,
}: {
  peers: DesktopState[]; trustId?: string;
  local: Project[];
  localId?: string;
  remoteId?: string;
  here: (id: string) => void;
  there: (id: string, trust: string) => void;
}) {

  return (
    <label className="mx-auto flex max-w-full items-center gap-2 px-4 pt-4 text-sm md:pt-10">
      Run on
      <select
        className="min-w-0 max-w-96 flex-1 rounded-md border bg-background p-2"
        value={remoteId ? trustId + "/" + remoteId : "local/" + localId}
        onChange={(e) => {
          const [host, id] = e.target.value.split("/");
          if (host !== "local") there(id, host);
          else here(id);
        }}
      >
        {local.map((p) => (
          <option key={p.id} value={"local/" + p.id}>
            This computer · {p.name}
          </option>
        ))}
        {remoteId && !peers.some(p => p.trustId === trustId && p.directory?.projects.some(item => item.id === remoteId)) &&
          <option disabled value={trustId + "/" + remoteId}>Project unavailable on {machineName(peers.find(p => p.trustId === trustId))}</option>}
        {peers.map(state => (
          <optgroup key={state.trustId} label={machineName(state)}>
            {state.directory?.projects.filter(p => !p.assistant).map(p => (
              <option key={p.id} disabled={!state.online || !state.directory?.control} value={state.trustId + "/" + p.id}>
                {machineName(state)} · {p.name} {p.githubRepo ?? ""}{!state.online ? " (offline)" : !state.directory?.control ? " (view only)" : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

type Call = (request: DesktopRequest) => Promise<DesktopResponse>;

type ChangesProps = { id: string; call: Call; local: boolean };

function Changes({ turns, picked, pick, ...props }: ChangesProps & {
  /** Undefined from a Mac on an older version, which has none to show. */
  turns: TurnChanges[] | undefined;
  /** What's on show: "" for all changes, LAST_TURN, or a turn (see turnSource). */
  picked: string;
  pick: (value: string) => void;
}) {
  const turn = pickedTurn(picked, turns);
  return (
    <section className="min-h-0 flex-1 overflow-auto p-4 text-sm">
      {!!turns?.length && (
        <select aria-label="Changes to show" className="mr-2 max-w-full truncate rounded-md border bg-background p-1.5" value={turn ? picked : ""} onChange={(e) => pick(e.target.value)}>
          <option value="">All changes</option>
          <TurnOptions turns={turns} picked={picked} />
        </select>
      )}
      <ChangesList key={turn?.seq ?? ""} turn={turn} {...props} />
    </section>
  );
}

/** One turn's changes, or all of them; made anew for each. */
function ChangesList({ id, call, local, turn }: ChangesProps & { turn: TurnChanges | undefined }) {
  const seq = turn?.seq;
  const [found, set] = useState<DesktopResponse>();
  const changes = found?.changes;
  const turnFiles = found?.turn;
  const [file, choose] = useState<Extract<DesktopRequest, { kind: "diff" }>>();
  const [patch, show] = useState<string>();
  const [error, fail] = useState("");
  const [refresh, reload] = useState(0);
  useEffect(() => {
    let live = true;
    fail("");
    show(undefined);
    if (!file) set(undefined);
    void call(file ?? { kind: "changes", id, ...(seq && { turn: seq }) }).then(
      (r) => {
        if (!live) return;
        if (file) show(r.diff);
        else set(r);
      },
      (e) => {
        if (live) fail(errorText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [id, call, file, refresh, seq]);
  const row = (section: "committed" | "uncommitted", f: FileChange) => {
    const active = file?.section === section && file.path === f.path && file.untracked === !!f.untracked;
    return (
      <div key={f.path + !!f.untracked}>
        <button
          className="flex w-full gap-3 rounded-md p-2 text-left hover:bg-muted"
          aria-expanded={active}
          onClick={() => {
            show(undefined);
            choose(active ? undefined : { kind: "diff", id, section, path: f.path, untracked: !!f.untracked, ...(seq && { turn: seq }) });
          }}
        >
          <span className="flex-1 wrap-anywhere">{f.path}</span>
          <span className="text-success">+{f.added ?? "–"}</span>
          <span className="text-destructive">−{f.removed ?? "–"}</span>
        </button>
        {active && (patch !== undefined ? <CodeBlock code={patch} language="diff" unbounded /> : !error && "Loading diff…")}
      </div>
    );
  };
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          choose(undefined);
          reload((n) => n + 1);
        }}
      >
        Refresh changes
      </Button>
      {error && <p role="alert">{error}</p>}
      {changes && <p className="pt-2 text-muted-foreground">{changeScope(changes.base, local)}</p>}
      {turn ? (
        <>
          {!turn.problem && <p className="pt-2 text-muted-foreground">{turnScope(turn, local)}</p>}
          {!turnFiles ? !error && <p>Loading changes…</p> : (
            <>
              {turnFiles.warning && <p className="pt-2 text-warning">{turnFiles.warning}</p>}
              <h3 className="mt-3 font-semibold">{turnFiles.files.length ? `Turn that ended ${turnTime(turn)} · ${turnFiles.files.length}` : "No files changed in this turn"}</h3>
              {turnFiles.files.map((f) => row("committed", f))}
            </>
          )}
        </>
      ) : changes === null ? (
        <p>No checkout available.</p>
      ) : !changes ? (
        !error && <p>Loading changes…</p>
      ) : (
        (["uncommitted", "committed"] as const).map(
          (section) =>
            (section !== "committed" || changes.base) && (
              <div key={section}>
                <h3 className="mt-3 font-semibold capitalize">
                  {section} · {changes[section].length}
                </h3>
                {changes[section].map((f) => row(section, f))}
              </div>
            ),
        )
      )}
      {!!changes?.untrackedOmitted && <p>{changes.untrackedOmitted} untracked files omitted.</p>}
    </>
  );
}

export function PeerQueue({
  queue,
  machine,
  running,
  resume,
  disabled,
}: {
  queue: ThreadQueue;
  machine: string;
  /** A turn is running. */
  running: boolean;
  resume?: () => void;
  disabled?: boolean;
}) {
  return (
    <>
      {!!queue.items.length && (
        <details className="max-h-32 overflow-auto text-sm">
          <summary className="cursor-pointer">
            {queue.items.length} queued · {machine}
          </summary>
          {queue.items.map((m) => (
            <p key={m.id} className="border-t py-1 whitespace-pre-wrap wrap-anywhere">
              {m.text}
              {!!m.attachments.length && (
                <span className="block text-muted-foreground">
                  Attachments on {machine} · {m.attachments.map((a) => a.name).join(", ")}
                </span>
              )}
              {m.editor && <span className="block text-warning">Being edited on {machine}</span>}
              {m.sending && <span className="block">Sending…</span>}
            </p>
          ))}
        </details>
      )}
      {queue.paused && (
        <div className={cn("text-xs", queue.paused === USER_PAUSE ? "text-muted-foreground" : "text-warning")}>
          {queue.paused}{queue.paused === USER_PAUSE && " " + queueHint(queue, running).text}{" "}
          {hasQueueActions(queue) && resume && (
            <Button size="xs" variant="outline" disabled={disabled} onClick={resume}>
              Resume queue
            </Button>
          )}
        </div>
      )}
    </>
  );
}

const empty = new Set<number>();
const noForks: never[] = [];
const noop = () => {};

export function PeerNotice({ error }: { error: string }) {
  return (
    <div role="alert" className="border-b p-3 text-sm text-warning">
      {error || "Offline"} · Showing last available state. Actions disabled. Nimis will retry automatically.
    </div>
  );
}

export function PairedConversation({
  settings,
  onStatus,
  state,
  directory,
  drafts,
  view,
  open,
  error,
}: {
  settings: Settings | null;
  state: DesktopState;
  directory: DesktopDirectory;
  onStatus: (live?: LiveStatus) => void;
  drafts: DraftStore;
  view: PeerView;
  open: (id: string) => void;
  error: string;
}) {
  const { collapseToolCalls, intermediateText } = settings ?? {};
  const { id, create, trustId } = view;
  const { device, online } = state;
  // This Mac's threads and other linked Macs', which agents there may have sent or answered from.
  const outer = useContext(ThreadNavContext);
  const elsewhere = useMemo(() => [{ threads: outer.threads, where: "this computer", open: outer.open }, ...(outer.elsewhere ?? []).filter(e => e.trustId !== trustId)],
    [outer, trustId]);
  const { grant, control, defaults } = directory;
  const machine = machineName(state);
  const call: Call = useCallback(
    (request) => window.nimis.desktop({ op: "thread", grant, trustId, device: device!, request }),
    [grant, trustId, device],
  );
  const [current, update] = useState<DesktopConversation | null>();
  const missing = current === null;
  const [events, append] = useState<StoredEvent[]>([]);
  const cursor = useRef(0);
  const [loadError, failed] = useState("");
  const key = create ? newThreadDraftKey(id) : threadDraftKey(id);
  const [pending, wait] = useDraft("pending:" + key, drafts);
  const sending = !!pending;
  const [uncertain, warn] = useDraft("warning:" + key, drafts);
  const [draft, write] = useDraft(key, drafts);
  const composer = useRef<HTMLTextAreaElement>(null);
  const draftReply = useCallback((text: string) => {
    const next = drafts.withAnswer(key, text);
    if (next.text.length > 32000) {
      toast.error("Shorten the draft before adding this answer.");
      return;
    }
    drafts.save(key, next);
    composer.current?.focus();
  }, [drafts, key]);
  const [changes, toggle] = useState(false);
  const [turn, pickTurn] = useState("");
  const openTurn = useCallback((seq: number) => {
    pickTurn(turnSource(seq));
    toggle(true);
  }, []);
  const [agent, showAgent] = useState<string | null>(null);
  const [folder, choose] = useDraft("workspace:" + key, drafts);
  // The project's own defaults on the owning desktop, where it has them.
  const start = directory.defaults.projects?.[id] ?? { ...directory.defaults, workspace: "worktree" as const };
  const workspace = id === NO_PROJECT || (folder || start.workspace) === "local" ? "local" : "worktree";
  const mounted = useRef(false);
  const focused = useWindowFocused();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (create || missing || !online || sending) return;
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    async function read() {
      let delay = 2000;
      try {
        const { conversation: c, events, missingThread } = await call({ kind: "read", id, after: cursor.current });
        if (!live) return;
        if (missingThread) {
          live = false;
          append([]);
          update(null);
          return;
        }
        if (!c || c.thread.id !== id || !events) throw new Error("Incompatible desktop response.");
        if (events.length) {
          cursor.current = events.at(-1)!.seq;
          append((old) => old.concat(events));
        }
        update(c);
        failed("");
        delay = c.more ? 0 : isBusy(c.thread.status) ? 300 : 1500;
      } catch (e) {
        if (live) failed(errorText(e));
      } finally {
        if (live) timer = setTimeout(read, delay);
      }
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [call, create, missing, online, sending, id]);

  const thread = current?.thread;
  // Sidebar polling is slower than an open conversation.
  const status = thread?.status,
    attentionAt = thread?.attentionAt;
  useEffect(() => {
    if (!status) return;
    onStatus({ id, status, attentionAt: attentionAt ?? null });
    return () => onStatus();
  }, [id, status, attentionAt, onStatus]);
  const project = directory.projects.find((p) => p.id === (create ? id : thread?.projectId));
  const disabled = (create && !project) || !online || !!error || !!loadError || !control || sending || !!uncertain || !!current?.more;
  const seen = !disabled && focused && !changes && (thread?.attentionAt ?? current?.replyReceipt);
  const wake = current?.wake;
  useEffect(() => {
    if (seen) void call({ kind: "seen", id, at: seen, wake }).catch(() => {});
  }, [seen, id, call, wake]);
  const approval = !disabled && focused && !changes && current?.approvals[0]?.id;
  useEffect(() => {
    if (approval) void call({ kind: "dismiss", id, approval, wake }).catch(() => {});
  }, [approval, id, call, wake]);
  const taskKey = JSON.stringify(current?.tasks ?? []);
  const liveTasks = useMemo(() => new Set<string>(JSON.parse(taskKey)), [taskKey]);
  const busy = thread && isBusy(thread.status);
  const queue = current?.queue;
  const waiting = current?.delivery === "queue";
  const unavailable = thread?.assistantDisabled
    ? "Assistant disabled on " + machine
    : thread?.workspace === "worktree" && !thread.worktreePath && !isSettingUp(thread.status)
      ? "Worktree unavailable on " + machine
      : "";
  const blocked = disabled || (!create && !current?.delivery);
  const canMessage = !blocked && !unavailable;
  const actions = busy && waiting ? runningActions(preferredAction(settings, thread.assistant), !!current.canSteer && !isSlashCommand(draft.trim())) : null;
  const alternative = actions?.alternative;
  const primary = actions?.primary ?? (create ? "create" : waiting ? "queue" : "send");
  const ready = canMessage && !!draft.trim();
  const revision = current?.revision;
  /** Whether it got there. Says so if it may not have. */
  const submit = useCallback(async (run: () => Promise<void>) => {
    wait("yes");
    try {
      await run();
      return true;
    } catch (e) {
      const message = errorText(e) + " · Delivery unconfirmed. Check " + machine + " before trying again.";
      warn(message);
      if (!mounted.current) toast.error(message);
      return false;
    } finally {
      wait("");
    }
  }, [machine, wait, warn]);
  const resend = useCallback((uuid: string) => submit(async () => {
    await call({ kind: "resend", id, uuid, operation: operationId(), revision: revision! });
  }), [submit, call, id, revision]);
  async function act(kind: "steer" | "stopTurn" | "interrupt" | "send" | "queue" | "create") {
    const stopping = kind === "stopTurn" || kind === "interrupt";
    if (blocked || (!stopping && !canMessage)) return;
    if (!stopping) {
      try {
        checkCommand(draft, thread?.provider ?? providerOfModel(start.model), !!thread?.sessionId, false);
      } catch (e) {
        showError(e);
        return;
      }
    }
    const message = kind === "queue" || kind === "send" || kind === "steer"
      ? drafts.forDesktop(key, thread?.provider, current?.acceptsPlainNames)
      : { text: draft };
    if (!message) {
      toast.error("Update Nimis on " + machine + " to send this suggested answer.");
      return;
    }
    await submit(async () => {
      const op = { id, operation: operationId(), revision: create ? defaults.revision : current!.revision };
      const result = await call(
        kind === "create"
          ? { ...op, kind, workspace, text: draft }
          : stopping
            ? { ...op, kind }
            : { ...op, kind, ...message },
      );
      if (create && !result.created) throw new Error("No thread ID received.");
      if (!stopping) write("");
      if (result.created) {
        if (mounted.current) open(result.created);
        else toast.success("Started on " + machine);
      }
    });
  }
  /** Neither does harm twice, so an unconfirmed one needs no check before trying again. */
  async function switchQueue(kind: "pause" | "resume") {
    wait("yes");
    try {
      const { queue: after } = await call({ kind, id, operation: operationId(), revision: current!.revision });
      if (kind === "pause" && after) tellIfGone(queue, after);
    } catch (e) {
      showError(e);
    } finally {
      wait("");
    }
  }
  if (missing) return <p role="status" className="m-auto p-5 text-sm">Thread no longer available on {machine}.</p>;
  return (
    <>
      <header className={cn("flex items-center gap-3 border-b px-5 py-3", !create && "md:pt-10")}>
        <Monitor className="size-4 shrink-0 text-info" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-semibold">{create ? "New thread" : (thread?.title ?? "Paired thread")}</h1>
          <div className="truncate text-xs text-muted-foreground" title={state.url}>
            {machine} · {project?.name} ·{" "}
            {thread
              ? [
                  thread.branch ?? thread.workspace,
                  thread.activeSettings?.model ?? thread.model ?? providerLabel(thread.provider),
                  thread.activeSettings?.effort ?? thread.effort,
                  thread.permissionChange?.from ?? thread.activeSettings?.permissionMode ?? thread.permissionMode,
                  thread.status,
                ].join(" · ")
              : [start.model, start.effort, start.mode].join(" · ")}
            {!control && " · View only"}
          </div>
        </div>
        {thread && (
          <Button size="sm" variant="outline" onClick={() => {
            pickTurn("");
            toggle(!changes);
          }}>
            {changes ? "Conversation" : "Changes"}
          </Button>
        )}
      </header>
      {(create ? start.legacyPermissions : current?.legacyPermissions) && (
        <p role="status" className="px-4 py-2 text-sm">
          {machine} still uses legacy permissions. Update that computer to migrate them to Auto.
        </p>
      )}
      {(!online || error || loadError) && <PeerNotice error={error || loadError} />}
      {create && !project ? (
        <p role="status" className="m-auto p-5 text-sm">Project unavailable on {machine}. Choose another project to start a thread.</p>
      ) : create ? (
        <section className="m-auto max-w-xl space-y-3 p-5">
          <h2 className="text-lg font-semibold">
            Start in {project?.name} on {machine}
          </h2>
          <p className="text-sm text-muted-foreground wrap-anywhere">{project?.path}</p>
          {id !== NO_PROJECT && (
            <select
              aria-label="Workspace"
              disabled={sending}
              className="rounded-md border bg-background p-2"
              value={workspace}
              onChange={(e) => choose(e.target.value === "local" ? "local" : "worktree")}
            >
              <option value="worktree">New worktree</option>
              <option value="local">Project folder</option>
            </select>
          )}
          <p className="text-sm">
            Runs on {machine} with its provider and permissions. This may spend usage.
            {workspace === "worktree" && !!project?.setupScript && " The project setup script will run."}
          </p>
        </section>
      ) : changes ? (
        <Changes id={id} call={call} local={thread?.workspace === "local"} turns={current?.turns} picked={turn} pick={pickTurn} />
      ) : !current || current.more ? (
        <p className="m-auto text-sm">{loadError || "Loading history… " + events.length}</p>
      ) : (
        <ThreadNavContext.Provider value={{ threads: directory.threads, projects: directory.projects, tasks: directory.tasks, open: (id) => open(id), elsewhere }}>
          <LinksContext.Provider
            value={{ repo: project?.githubRepo ?? null, links: current.thread.links, jiraSites: [], paired: true, loadRemoteImages: false }}
          >
            <Owner.Provider value={{ device: device!, trustId, grant, disabled }}>
              <Timeline
                threadId={pairedId(trustId, id)}
                title={current.thread.title}
                agent={providerLabel(current.thread.provider)}
                loaded
                loadOutput={undefined}
                readAloud={false}
                paired={{ partial: current.partial, tasks: liveTasks }}
                events={events}
                approvals={current.approvals}
                running={!!busy}
                waiting={current.thread.resumeWait && resumeWaitText(current.thread.resumeWait, machine)}
                compacting={false}
                settingUp={isSettingUp(current.thread.status)}
                onError={showError}
                collapseToolCalls={collapseToolCalls}
                intermediateText={intermediateText}
                forks={noForks}
                forkSeqs={empty}
                onFork={noop}
                turns={current.turns}
                onOpenTurn={openTurn}
                onDraftReply={canMessage ? draftReply : undefined}
                onResend={canMessage ? resend : undefined}
                queuedResends={queuedResends(current.queue)}
                onOpenLocal={noop}
                onOpenThread={open}
                openAgent={agent}
                onOpenAgent={showAgent}
                agentPanel={null}
              />
            </Owner.Provider>
          </LinksContext.Provider>
        </ThreadNavContext.Provider>
      )}
      {uncertain && (
        <div className="p-3 text-sm text-warning" role="alert">
          {uncertain}
          <Button variant="outline" size="sm" onClick={() => warn("")}>
            I’ve checked
          </Button>
        </div>
      )}
      {thread && <PairedSettings thread={thread} legacyPolicyChange={current?.legacyPolicyChange} control={control} />}
      {(create || current) && (control || !!queue?.items.length || queue?.paused) && (
        <div className="mx-auto w-full max-w-3xl space-y-2 p-3">
          {queue && (
            <PeerQueue
              queue={queue}
              machine={machine}
              running={!!busy}
              // The user's own pause can be switched while nothing can be sent yet (during setup, say).
              disabled={queue.paused === USER_PAUSE ? disabled : !canMessage || (busy && !current?.canPauseQueue)}
              resume={control ? () => void switchQueue("resume") : undefined}
            />
          )}
          {control && (
            <>
              {unavailable && (
                <p role="status" className="text-xs text-warning">
                  {unavailable}
                </p>
              )}
              {current?.delivery === null && (
                <p role="status" className="text-xs text-muted-foreground">
                  Waiting for {machine} to finish resuming, switching, stopping or setting up the session.
                </p>
              )}
              {current?.canSteer && thread?.provider === "codex" && (
                <p className="text-xs text-muted-foreground">Codex may start another turn on {machine} if it can’t accept steering now.</p>
              )}
              <Textarea
                ref={composer}
                aria-label={"Message " + machine}
                placeholder={"Message " + machine + "…"}
                maxLength={32000}
                className="max-h-40"
                value={draft}
                disabled={sending}
                onKeyDown={(e) => {
                  if (!actions || e.key !== "Enter") return;
                  const alternate = e.altKey && !e.metaKey && !e.ctrlKey;
                  if (!shouldSubmitOnEnter(e.nativeEvent, !alternate && touchScreen(), false)) return;
                  e.preventDefault();
                  if (ready && !e.repeat) void act(alternate && alternative ? alternative : primary);
                }}
                onChange={(e) => write(e.target.value, undefined, e.target.selectionStart)}
              />
              <div className="flex flex-wrap justify-end gap-2">
                {queue && current?.canPauseQueue && !queueHeld(queue) && (busy || isSettingUp(thread!.status) || !!queue.items.length) && (
                  <Button size="sm" variant="outline" disabled={disabled} onClick={() => void switchQueue("pause")}>
                    Pause queue
                  </Button>
                )}
                {busy && current?.canStopTurn && (
                  <Button size="sm" variant="destructive" disabled={blocked} onClick={() => void act("stopTurn")}>
                    Stop
                  </Button>
                )}
                {busy && (
                  <Button size="sm" variant="outline" disabled={blocked} onClick={() => void act("interrupt")}>
                    Stop and pause
                  </Button>
                )}
                {alternative && (
                  <Button size="sm" variant="outline" disabled={!ready} title={ALTERNATIVE_KEYS} aria-keyshortcuts="Alt+Enter"
                    onClick={() => void act(alternative)}>
                    {alternative === "steer" ? "Steer" : "Queue"}
                  </Button>
                )}
                <Button size="sm" disabled={!ready} onClick={() => void act(primary)} aria-keyshortcuts={actions ? primaryShortcuts(alternative) : undefined}>
                  {primary === "create" ? "Start" : primary === "queue" ? "Queue" : primary === "steer" ? "Steer" : "Send"} on {machine}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
