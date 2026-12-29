// A linked computer's thread, and starting one there, on the same pages as this computer's own. Their calls
// go to that computer by the thread's id (see pairedApi.ts). Computers on an older version get the simpler
// page in PairedConversation.tsx.

import { type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { autoReadAllowed } from "@shared/attention";
import type { DesktopDirectory, DesktopState } from "@shared/desktop";
import { type ComputerSettings, withOwnerSettings } from "@shared/pairedCalls";
import type { PromptTemplate } from "@shared/templates";
import { type ProviderUsage, type Settings, type Thread, type Workspace } from "@shared/types";
import { Owner } from "./decisionOwner";
import { forkDraftKey, newThreadDraftKey } from "./drafts";
import { useLoadOnce } from "./firstLoad";
import { LoadFailure } from "./LoadFailure";
import { threadFamily } from "./forkView";
import { touchScreen } from "./narrow";
import { NewThread } from "./NewThread";
import { fetchThere, machineName, type PairedHost, pairedSession, startKey, unsure } from "./pairedApi";
import { pairedId, pairedRef, pairedThread } from "./pairedId";
import type { ThreadCommands } from "./paletteCommands";
import { ThreadNavContext } from "./ThreadRefs";
import { HostNotices, ThreadView } from "./ThreadView";
import type { MessageFocus } from "./Timeline";
import { useWindowFocused } from "./alerts";

/** Opens a thread on the same computer, by the id that computer knows it by. */
type Open = (id: string, seq?: number) => void;

interface There {
  peer: DesktopState;
  directory: DesktopDirectory;
  /** Why the linked computers couldn't be asked about lately, or "". */
  error: string;
  open: Open;
}

/** What's in the page is the other computer's: threads named in it are looked up there first, then here and on others. */
function Elsewhere({ peer, directory, open, children }: There & { children: ReactNode }) {
  const outer = useContext(ThreadNavContext);
  const nav = useMemo(() => ({
    threads: directory.threads, projects: directory.projects, tasks: directory.tasks, open,
    elsewhere: [{ threads: outer.threads, where: "this computer", open: outer.open }, ...(outer.elsewhere ?? []).filter((e) => e.trustId !== peer.trustId)],
  }), [outer, directory, open, peer.trustId]);
  return <ThreadNavContext.Provider value={nav}>{children}</ThreadNavContext.Provider>;
}

function hostOf({ peer, directory, error }: Omit<There, "open">, failed: string | null, unconfirmed: string | null, onChecked: () => void): PairedHost {
  const name = machineName(peer);
  const offline = !peer.online || !!error || !!failed;
  const viewOnly = !directory.control;
  // Why it can't be read, unless it's only that it's away.
  const reason = failed && peer.online && !failed.startsWith("Offline.") ? ` ${failed.replace(/[^.!?]$/, "$&.")}` : "";
  return {
    name, offline, viewOnly,
    blocked: offline || viewOnly,
    ...(unconfirmed && { unconfirmed: { text: unconfirmed, onChecked } }),
    ...(offline && { notice: `Can’t reach ${name}. This is how the thread was when last seen${viewOnly ? "" : ", and nothing can be done to it until the connection is back"}.${reason} Nimis keeps trying.` }),
  };
}

const useUnsure = (key: string) => useSyncExternalStore(unsure.subscribe, () => unsure.get(key), () => unsure.get(key));

export function PairedThread({ id, focus, settings, attentionSettings, loadRemoteImages, commands, onStatus, onFork, onOpenReading, ...there }: There & {
  id: string;
  focus?: MessageFocus;
  settings: Settings | null;
  attentionSettings: Settings | null;
  loadRemoteImages: boolean;
  commands: RefObject<ThreadCommands | null>;
  /** The thread's status, which is newer here than in the computer's list of threads. */
  onStatus: (live?: Pick<Thread, "id" | "status" | "attentionAt">) => void;
  /** Starts a fork of it after the reply at `seq`. */
  onFork: (projectId: string, id: string, seq: number) => void;
  /** Opens any thread by the id this computer knows it by. */
  onOpenReading: (threadId: string) => void;
}) {
  const { peer, directory, open } = there;
  const trustId = peer.trustId!;
  const threadId = pairedId(trustId, id);
  const [session] = useState(() => pairedSession(threadId));
  useEffect(() => session.open(), [session]);
  const { conversation, loaded, current, missing, error } = useSyncExternalStore(session.subscribe, session.get, session.get);
  const unconfirmed = useUnsure(threadId);
  const canSteer = !!conversation?.canSteer;
  const host = useMemo(() => ({ ...hostOf({ peer, directory, error: there.error }, error, unconfirmed, () => unsure.set(threadId, null)), canSteer }),
    [machineName(peer), peer.online, directory.control, there.error, error, unconfirmed, threadId, canSteer]);
  const thread = conversation?.thread;
  const page = conversation?.page;

  const { status, attentionAt = null } = thread ?? {};
  useEffect(() => {
    if (!status) return;
    onStatus({ id, status, attentionAt });
    return () => onStatus();
  }, [id, status, attentionAt, onStatus]);

  // Being looked at here counts there too, as on this computer.
  const focused = useWindowFocused();
  const { grant } = directory;
  const wake = conversation?.wake;
  const tell = !host.blocked && focused;
  const seen = tell && (thread?.attentionAt ?? conversation?.replyReceipt);
  const approval = tell && conversation?.approvals[0]?.id;
  const receipt = useCallback((request: { kind: "seen"; at: number | string } | { kind: "dismiss"; approval: string }) =>
    void window.nimis.desktop({ op: "thread", grant, trustId, device: peer.device!, request: { ...request, id, wake } }).catch(() => {}),
  [grant, trustId, peer.device, id, wake]);
  useEffect(() => {
    if (seen) receipt({ kind: "seen", at: seen });
  }, [seen, receipt]);
  useEffect(() => {
    if (approval) receipt({ kind: "dismiss", approval });
  }, [approval, receipt]);

  // How it runs is up to its own computer; how it looks here is up to this one.
  const owner = page?.settings;
  const merged = useMemo(() => (settings && owner ? withOwnerSettings(settings, owner) : null), [settings, owner]);
  const project = directory.projects.find((p) => p.id === thread?.projectId);
  const listed = directory.threads.find((t) => t.id === id);
  const familyKey = listed ? JSON.stringify(threadFamily(directory.threads, listed)) : "";
  const family = useMemo(() => (familyKey ? JSON.parse(familyKey) : null), [familyKey]);
  const fork = useCallback((projectId: string, _paired: string, seq: number) => onFork(projectId, id, seq), [onFork, id]);
  const decisions = useMemo(() => ({ device: peer.device!, trustId, grant, disabled: host.viewOnly, held: host.offline }), [peer.device, trustId, grant, host.viewOnly, host.offline]);

  if (missing) return <p role="status" className="m-auto p-5 text-sm">This thread is no longer available on {host.name}.</p>;
  if (!thread || !loaded || !page) return (
    <p role="status" className="m-auto max-w-md p-5 text-center text-sm text-muted-foreground">{!host.offline ? "Loading thread…"
      : error && peer.online ? `Couldn’t load this thread from ${host.name}. ${error} Nimis keeps trying.`
      : `Can’t reach ${host.name}. The thread will load once the connection is back. Nimis keeps trying.`}</p>
  );
  return (
    <Elsewhere {...there}>
      <Owner.Provider value={decisions}>
        <ThreadView
          thread={thread}
          host={host}
          acknowledgeReply={false}
          automaticReading={current && autoReadAllowed(attentionSettings, thread)}
          repo={project?.githubRepo ?? null}
          projectPath={project?.path}
          titling={!!directory.sidebar?.titling.includes(id)}
          compacting={page.compacting}
          approvals={conversation.approvals}
          tasks={page.tasks ?? undefined}
          usage={page.usage}
          settings={merged}
          loadRemoteImages={loadRemoteImages}
          commands={commands}
          focus={focus}
          family={family}
          onFork={fork}
          onOpenThread={open}
          onOpenReading={onOpenReading}
        />
      </Owner.Provider>
    </Elsewhere>
  );
}

/** Starting a thread in a linked computer's project, or forking one of its threads, with its own defaults, models and templates. */
export function PairedNewThread({ projectId, fork, request, workspace, settings, ...there }: There & {
  projectId: string;
  fork?: { threadId: string; seq: number };
  request: number;
  workspace?: Workspace;
  settings: Settings;
}) {
  const { peer, directory, open } = there;
  const trustId = peer.trustId!;
  const about = pairedId(trustId, projectId);
  const from = fork ? pairedId(trustId, fork.threadId) : about;
  const unconfirmed = useUnsure(startKey(from));
  const host = hostOf(there, null, unconfirmed, () => unsure.set(startKey(from), null));
  const project = directory.projects.find((p) => p.id === projectId);
  const shown = useMemo(() => project && { ...project, id: about }, [project, about]);
  const [owner, setOwner] = useState<{ settings: ComputerSettings; usage: ProviderUsage; templates: PromptTemplate[] }>();
  const latest = useRef(0);
  const load = async () => {
    const asked = ++latest.current;
    const [settings, usage, templates] = await Promise.all([fetchThere(about, "getSettings"), fetchThere(about, "getUsage"), fetchThere(about, "listTemplates")]);
    // One asked for later has come already.
    if (asked === latest.current) setOwner({ settings, usage, templates });
  };
  const missing = useLoadOnce(load);
  // One that couldn't be asked for is, once the computer is back.
  const { offline } = host;
  const retry = !owner && !offline ? missing?.retry : undefined;
  useEffect(() => {
    if (!offline) retry?.();
  }, [offline]);
  // They can change there while this is open, and nothing says so. What's shown stays if that fails.
  const fresh = useWindowFocused() && !offline;
  useEffect(() => {
    if (fresh && owner) void load().catch(() => {});
  }, [fresh]);
  const parent = fork && directory.threads.find((t) => t.id === fork.threadId);
  if (!shown) return <p role="status" className="m-auto p-5 text-sm">Project unavailable on {host.name}. Choose another project to start a thread.</p>;
  if (host.viewOnly) return <p role="status" className="m-auto p-5 text-sm">{host.name} only shares its threads to view. Start this one there.</p>;
  if (!owner && offline) return <p role="status" className="m-auto max-w-md p-5 text-center text-sm text-muted-foreground">Can’t reach {host.name}. Its settings for new threads will load once the connection is back. Nimis keeps trying.</p>;
  if (!owner) return (
    <div className="m-auto p-5 text-sm">
      {missing ? <LoadFailure text={`Couldn’t load ${host.name}’s settings for new threads. ${missing.reason}`} retry={missing.retry} /> : <p role="status">Loading…</p>}
    </div>
  );
  const key = fork ? forkDraftKey(from, fork.seq) : newThreadDraftKey(about);
  return (
    <Elsewhere {...there}>
      {(host.offline || host.unconfirmed) && (
        <div className="mx-auto w-full max-w-180 px-6 pt-4">
          <HostNotices host={{ ...host, notice: host.offline ? `Can’t reach ${host.name}. You can start this once the connection is back. Nimis keeps trying.` : undefined }} focus={() => touchScreen() || document.querySelector("textarea")?.focus()} />
        </div>
      )}
      <NewThread
        key={key}
        draftKey={key}
        project={shown}
        workspace={workspace}
        request={request}
        fork={fork && { thread: parent && pairedThread(trustId, parent), seq: fork.seq }}
        template={undefined}
        templates={owner.templates}
        templatesLoaded
        syncTemplate={async () => {}}
        projects={directory.projects}
        settings={withOwnerSettings(settings, owner.settings)}
        usage={owner.usage}
        machine={host.name}
        held={host.blocked || !!unconfirmed}
        upsertThread={(created) => created}
        onCreated={(created, stillHere) => {
          const { id } = pairedRef(created.id)!;
          if (stillHere) open(id);
          else toast.success(`Started ${created.title} on ${host.name}`, { action: { label: "Open", onClick: () => open(id) } });
        }}
      />
    </Elsewhere>
  );
}
