import { Checkbox } from "@/components/ui/checkbox";
import { autoReadAllowed } from "@shared/attention";
import { ASSISTANT_ORDER, foldedMacs, linkedNeeds, draftsKey, machines, macSection, ordered, remoteClient, searchMacs, sectionNeeds, useLayout, withAssistantOrder } from "./sidebarLayout";
import { PrivateThreads } from "./PrivateThreads";
import { NO_PROJECT, generalTasks } from "@shared/types";
import { withOwnerSettings } from "@shared/pairedCalls";
import { CodexModels, useModelDiscovery } from "./codexModels";
import { ArrowDownWideNarrow, CalendarClock, ChevronLeft, ChevronRight, FolderPlus, Plus, Search, Settings as SettingsIcon } from "lucide-react";
import { Profiler, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type Project,
  type Settings,
  type TaskCounts,
  type Thread,
  type Workspace,
  isBusy,
  SETUP_ENV,
} from "@shared/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { showError } from "./errors";
import { LoadFailure } from "./LoadFailure";
import { ProjectTasks } from "./ProjectTasks";
import { CommandPalette, type ThreadCommands } from "./CommandPalette";
import { isMac, shortcutFor, shortcutLabel } from "./shortcuts";
import { issuePrompt } from "@shared/issues";
import { ActivitySummary } from "./ActivitySummary";
import { afterDeletion, projectBeside, reopened, START } from "./startView";
import { BuildProvider, BuildIndicator, BuildSlotsPage, BuildSlotsRow } from "./BuildQueue";
import { DashboardButton, DashboardRow } from "./dashboard/DashboardButton";
import { linkedQuestions } from "./dashboard/LinkedQuestions";
import { DashboardPage } from "./dashboard/DashboardPage";
import { movedAnswer, needsYou, remainingWaiting } from "./dashboard/model";
import { cardsNeeded, nothingOpen, useDashboardItems, useSavedFailure } from "./dashboardItems";
import { useAttentionAlerts, useWindowFocused } from "./alerts";
import { moveId } from "./reorder";
import { type OpenApps } from "@shared/openIn";
import { DraftStore, drafts, forkDraftKey, newThreadDraftKey } from "./drafts";
import { linkedThreads, SettleChildrenDialog, ThreadNavContext } from "./ThreadRefs";
import { threadsToSettle, unsettledDescendants } from "./threadTree";
import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { FormPage, IconButton, SettingRow } from "./FormParts";
import { SchedulesView } from "./Schedules";
import { useDiskWarning } from "./BuildOutput";
import { useFailedUpdateNotice } from "./failedUpdate";
import { ProjectStorageCard } from "./Storage";
import { watchAnswerDrafts } from "./externalLink";
import { QuestionDrafts } from "./Question";
import type { DesktopDirectory, DesktopState } from "@shared/desktop";
import { machineName, pairedSession, setPairedPeers, takesCalls, unsure } from "./pairedApi";
import { isPaired, pairedId, pairedRef, pairedThread } from "./pairedId";
import { PairedNewThread, PairedThread } from "./PairedThread";
import { PairedConversation, RunOn, sharedProject, type PeerView } from "./PairedConversation";
import { LimitedThread, MacStatus, peerRoute, useDesktops } from "./Desktops";
import { SidebarResizeHandle, useSidebarWidth } from "./SidebarResizeHandle";
import { SIDEBAR_ID, sidebarShortcutApplies, SidebarToggle, useSidebarHidden } from "./SidebarToggle";
import { DEFAULT_QUESTION_MODES } from "@shared/dashboard";
import { QuestionDefaults } from "./QuestionMode";
import { dropPlace, EditLengths, HideDefault, MacRows, RenameOpenThreadsButton } from "./Sidebar";
import { ProjectThreadDefaults } from "./ProjectThreadDefaults";
import { useBackendState } from "./state";
import { useNarrow } from "./narrow";
import { NewThread } from "./NewThread";
import { ThreadView } from "./ThreadView";
import { useSwipeBack } from "./swipeBack";
import { phoneBack } from "./phoneBack";
import { useMinuteTick } from "./time";
import { type MessageFocus } from "./Timeline";
import { SearchField, SearchResults, useSearch } from "./Search";
import { resultMessage } from "./searchView";
import { Heading, LengthsDialog, SettingsView } from "./Settings";
import type { SettingsSection, ShowSetting } from "./settingsIndex";
import { useReadAloudCleanup } from "./ReadAloud";
import { HISTORY_SUBTITLES, type HistoryTab, UsageHistoryView } from "./UsageHistoryView";
import { ComputerStats } from "./ComputerStats";
import { UsageMeter } from "./UsageMeter";
import { recheckUsageOnFocus } from "./usageRecheck";
import { onProfilerRender } from "./perfMonitor";
import { PerfOverlay } from "./PerfOverlay";
import { RemovedNotice } from "./RemovedNotice";
import { type ThreadFamily, threadFamily } from "./forkView";
import { onSettleRequest, settleThreadNow } from "./threadActions";
import logoUrl from "../../../assets/icon.png";

export type View =
  /** On a phone, the sidebar. */
  | { kind: "empty" }
  /** Where Nimis opens. `visit` is a new number each time the user goes there, so the page takes the focus. */
  | { kind: "dashboard"; visit?: number }
  | { kind: "build-slots" }
  /**
   * `at` is a message to show, from a search result; a new object each time, so choosing it again shows it again.
   * `from` is set when it was opened from the dashboard, where a phone's back button then goes.
   */
  | { kind: "thread"; threadId: string; at?: MessageFocus; from?: "dashboard" | "build-slots" }
  /**
   * `request` tells one ask for a new thread from the next, so asking again applies `workspace` again.
   * Explicit workspaces override role defaults. Without one, use the restored role or a worktree.
   * A palette template keeps any unspecified choices. With `fork`, the new thread is a fork of that
   * thread after the reply at `seq`. `issue` is the GitHub issue to link, "owner/repo#12".
   */
  | { kind: "new-thread"; projectId: string; workspace?: Workspace; request: number; issue?: string; templateId?: string; fork?: { threadId: string; seq: number } }
  | { kind: "project-tasks"; projectId: string }
  | { kind: "project-settings"; projectId: string }
  /**
   * `section` is the page to show. Without one, it's General, or on a phone the list of them. `show` is
   * what a search found there.
   */
  | { kind: "settings"; section?: SettingsSection; show?: ShowSetting }
  | { kind: "schedules" }
  | PeerView
  | { kind: "usage-history"; provider: HistoryTab };

/** Where the open thread is kept for the tab (sessionStorage), to open it again after a reload. */
const OPEN_THREAD_KEY = "nimis:open-thread";

const NO_PEERS: DesktopState[] = [];

/** The 64×64 pixel art logo. Shown at 32 or 64 CSS pixels so it scales by whole pixels on 1× and 2× screens. */
function Logo({ className }: { className?: string }) {
  return <img src={logoUrl} alt="" draggable={false} className={cn("size-8 shrink-0 [image-rendering:pixelated]", className)} />;
}

export function App() {
  const [editingLengths, setEditingLengths] = useState(false);
  const editLengths = useCallback(() => setEditingLengths(true), []);
  const layout = useLayout();
  const { refreshUsage, loaded, listsMissing, settingsMissing, projects: savedProjects, threads: savedThreads, approvals, titling, compacting, tasks, settings, attentionSettings, loadRemoteImages, usage, templates, templatesLoaded, retryTemplates, syncTemplate, syncSettings, syncProject, upsertProject, upsertThread } = useBackendState();
  // Everything below lists the assistants in the order the user dragged them into. It's only for show:
  // the default one is marked on its home, never the first (see defaultAssistantHome).
  const assistantOrder = layout.orders[ASSISTANT_ORDER];
  const registered = useMemo(() => ordered(savedProjects, assistantOrder), [savedProjects, assistantOrder]);
  const threads = useMemo(() => withAssistantOrder(savedThreads, registered), [savedThreads, registered]);
  const codexModels = useModelDiscovery(settings?.providers.includes("codex") ?? false);
  // refreshUsage is a new function each render but always does the same, so the first one is enough.
  useEffect(() => recheckUsageOnFocus(refreshUsage), []);
  const sidebar = useSidebarWidth();
  const [recentFirst, setRecentFirst] = useState(() => localStorage.getItem("nimis.threadOrder") === "recent");
  const threadList = useRef<HTMLElement>(null);
  const manualScroll = useRef(0);
  useLayoutEffect(() => {
    if (threadList.current) threadList.current.scrollTop = recentFirst ? 0 : manualScroll.current;
  }, [recentFirst]);
  function toggleThreadOrder() {
    if (!recentFirst) manualScroll.current = threadList.current?.scrollTop ?? 0;
    setRecentFirst(!recentFirst);
    try {
      localStorage.setItem("nimis.threadOrder", recentFirst ? "manual" : "recent");
    } catch {
      // The view still works for this window when storage is full.
    }
  }
  const [view, setView] = useState<View>(START);
  const narrow = useNarrow();
  const sidebarHidden = useSidebarHidden(narrow);
  /** The sidebar thread whose name is being edited. */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /** A settle waiting on the user's answer about the threads it started. */
  const [settleAsk, setSettleAsk] = useState<{ thread: Thread; children: Thread[] } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** What the open thread's view lets the palette do; ThreadView fills it in. */
  const threadCommands = useRef<ThreadCommands | null>(null);
  const newThreadRequests = useRef(0);
  /** What's typed in the sidebar's search field. While it has words, the sidebar shows what it finds. */
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const found = useSearch(search);
  // The assistant's project only holds the assistant, which is pinned above the rest: it's no place for threads.
  const allProjects = useMemo(() => [
    ...registered.map(p => p.name.trim().toLowerCase() === generalTasks.name.toLowerCase()
      ? { ...p, name: `Repository · ${p.name}` } : p),
    generalTasks,
  ], [registered]);
  const projects = useMemo(() => ordered(allProjects.filter(p => !p.assistant), layout.orders.local), [allProjects, layout.orders.local]);
  const searching = search.trim() !== "";
  useMinuteTick();

  // The open thread is kept for the tab, so a reload (a phone reloading a tab it put away, pairing
  // again) opens it again once the threads have loaded.
  const [reopen, setReopen] = useState(() => sessionStorage.getItem(OPEN_THREAD_KEY));
  useEffect(() => {
    if (!reopen) return;
    const next = reopened(view, reopen, threads, loaded);
    setView(next.view);
    setReopen(next.reopen);
  }, [view, threads, reopen, loaded]);
  useEffect(() => {
    if (view.kind === "thread") sessionStorage.setItem(OPEN_THREAD_KEY, view.threadId);
    else if (!reopen) sessionStorage.removeItem(OPEN_THREAD_KEY);
  }, [view, reopen]);

  // Leave views whose thread or project was deleted.
  useEffect(() => {
    if (view.kind === "thread" && !threads.some((t) => t.id === view.threadId)) setView(afterDeletion(view));
    if ((view.kind === "new-thread" || view.kind === "project-tasks" || view.kind === "project-settings") && !projects.some((p) => p.id === view.projectId))
      setView(afterDeletion(view));
  }, [threads, projects, view]);

  const addProject = async () => {
    try {
      const project = await upsertProject(window.nimis.addProject());
      if (project) newThread(project.id);
    } catch (err) {
      showError(err);
    }
  };

  // Leave a linked computer's thread once it was deleted from here.
  useEffect(() => window.nimis.onEvent((e) => {
    if (e.type === "thread-deleted") setView((view) => (view.kind === "peer" && !view.create && pairedId(view.trustId, view.id) === e.threadId ? afterDeletion(view) : view));
  }), []);

  // A notification the user clicked (desktop app only).
  useEffect(
    () =>
      window.nimis.onEvent((e) => {
        if (e.type !== "open-thread") return;
        const ref = pairedRef(e.threadId);
        if (ref) setView({ kind: "peer", trustId: ref.trustId, id: ref.id });
        else setView({ kind: "thread", threadId: e.threadId });
      }),
    [],
  );

  const currentThread = view.kind === "thread" ? threads.find((t) => t.id === view.threadId) : undefined;
  const focused = useWindowFocused();
  useAttentionAlerts(currentThread, settings, focused,
    view.kind === "peer" && !view.create ? pairedId(view.trustId, view.id) : undefined);
  /** The thread in front of the user: it doesn't wait on them, whatever it last did. */
  const isSeen = (t: Thread) => focused && currentThread?.id === t.id;

  const openThreadId = view.kind === "thread" ? view.threadId : null;
  const pair = useDesktops({ folded: foldedMacs(layout.flags), open: view.kind === "peer" ? view.trustId : undefined, thread: view.kind === "peer" ? view.id : undefined });
  const remoteApp = remoteClient(pair.state);
  const peers = pair.state?.peers ?? NO_PEERS;
  // Before the pages below render, as their calls go by it.
  setPairedPeers(peers);
  useEffect(() => {
    if (!pair.state) return;
    const linked = new Set(peers.map((p) => p.trustId!));
    drafts.pruneUnlinked(linked);
    unsure.pruneUnlinked(linked);
  }, [!pair.state, peers.map((p) => p.trustId).join()]);
  /** Each linked computer's threads by the ids this one knows them by, kept while it can't be reached. */
  const listed = useRef(new Map<string, Thread[]>());
  /** Every thread that can be opened. */
  const readable = useMemo(() => {
    const before = listed.current;
    listed.current = new Map(peers.map((p) => [p.trustId!, p.directory?.threads.map((t) =>
      ({ ...pairedThread(p.trustId!, t), parentId: t.parentId && pairedId(p.trustId!, t.parentId) })) ?? (p.peerSharing === "off" ? [] : before.get(p.trustId!) ?? [])]));
    return [...threads, ...[...listed.current.values()].flat()];
  }, [threads, peers]);
  useReadAloudCleanup(readable, attentionSettings);
  const peer = view.kind === "peer" ? peers.find(p => p.trustId === view.trustId) : undefined;
  const directory = peer?.directory;
  // Each peer's in-memory drafts and uncertain sends survive navigation, and that computer restarting.
  const buffers = useRef(new Map<string, { drafts: DraftStore; questions: React.ContextType<typeof QuestionDrafts> }>());
  const localQuestions = useContext(QuestionDrafts);
  useLayoutEffect(() => watchAnswerDrafts(localQuestions, buffers.current, loaded ? approvals : undefined), [localQuestions, loaded, approvals]);
  useEffect(() => {
    const kept = new Set(peers.map(draftsKey));
    for (const key of buffers.current.keys()) if (!key || !kept.has(key)) buffers.current.delete(key);
  }, [peers]);
  const bufferFor = (bufferKey: string) => {
    const saved = buffers.current.get(bufferKey);
    if (saved) return saved;
    const next = { drafts: new DraftStore(() => undefined), questions: new Map() };
    buffers.current.set(bufferKey, next);
    return next;
  };
  const { drafts: pairedDrafts, questions: pairedQuestions } = bufferFor(draftsKey(peer));
  const peerKey = view.kind === "peer" ? [view.trustId, view.id, view.create].join("/") : "";
  const openedAt = useMemo(() => Date.now(), [peerKey]);
  // What the open thread's computer last shared, for while it can't be reached.
  const lastShared = useRef<{ trustId: string; directory: DesktopDirectory }>(undefined);
  if (view.kind !== "peer" || !takesCalls(peer)) lastShared.current = undefined;
  else if (directory) lastShared.current = { trustId: view.trustId, directory };
  const route = view.kind === "peer" ? peerRoute(pair, view, openedAt, lastShared.current) : undefined;
  const [livePeer, setLivePeer] = useState<Pick<Thread, "id" | "status" | "attentionAt">>();
  const connected = peers.filter(p => p.online && p.directory);
  const showPeer = (id: string, create = false, trustId = peer!.trustId!) =>
    setView({ kind: "peer", id, create, trustId, ...(create && { request: ++newThreadRequests.current }) });
  const peerTrust = view.kind === "peer" ? view.trustId : "";
  const openBeside = useCallback((id: string, seq?: number) => setView({ kind: "peer", trustId: peerTrust, id, ...(seq !== undefined && { at: { seq } }) }), [peerTrust]);
  const forkBeside = useCallback((projectId: string, threadId: string, seq: number) =>
    setView({ kind: "peer", trustId: peerTrust, id: projectId, create: true, request: ++newThreadRequests.current, fork: { threadId, seq } }), [peerTrust]);
  /** The linked computer on screen takes the calls of this computer's own pages. */
  const sharedPages = route?.kind === "full" && takesCalls(route.peer);
  const peerId = view.kind === "peer" && sharedPages ? pairedId(view.trustId, view.id) : undefined;
  const peerModels = useModelDiscovery(!!peerId && !!directory?.control && !!peer?.online, peerId);
  // For the palette, which rendering this again brings up to date as it opens. Nothing can be done to the thread while it can't be reached.
  const peerPage = view.kind === "peer" && !view.create && peerId && paletteOpen ? pairedSession(peerId).get() : undefined;
  const peerThread = directory?.control && peer?.online && !peerPage?.error ? peerPage?.conversation : undefined;
  const macs = machines(peers, layout.orders.macs);
  const localMatches = found?.query === search.trim() ? found.results : null;
  const matchesByMac = searching ? searchMacs(macs, search, allProjects, threads, localMatches ?? []) : [];
  const [dragMac, setDragMac] = useState<string>();
  // The open thread's approvals, as an array that only changes when they do, so ThreadView and its
  // timeline don't re-render whenever another thread updates.
  const threadApprovals = useMemo(() => approvals.filter((a) => a.threadId === openThreadId), [approvals, openThreadId]);
  const currentProject =
    view.kind === "new-thread" ? projects.find(p => p.id === view.projectId)
    : view.kind === "project-tasks" || view.kind === "project-settings" ? registered.find(p => p.id === view.projectId && !p.assistant) : undefined;

  /** The project a new thread goes in by default: the one on screen, else the first. */
  const defaultProjectId = (currentThread?.assistant ? undefined : currentThread?.projectId) ?? currentProject?.id ?? projects[0]?.id ?? NO_PROJECT;
  const newHere = (projectId: string, workspace?: Workspace) =>
    setView({ kind: "new-thread", projectId, workspace, request: ++newThreadRequests.current });
  const newThread = (projectId: string) => {
    const local = projects.find(p => p.id === projectId);
    const repo = local?.githubRepo?.toLowerCase();
    const last = repo && pair.state?.lastUsed?.[repo];
    const host = connected.find(p => p.device === last && p.directory?.control);
    const remote = local && host && sharedProject(local, projects, host.directory!.projects);
    if (remote) showPeer(remote.id, true, host!.trustId);
    else newHere(projectId);
  };
  // Kept for the app's lifetime, so the memoized thread view and timeline don't re-render for them.
  const forkThread = useCallback(
    (projectId: string, threadId: string, seq: number) =>
      setView({ kind: "new-thread", projectId, workspace: "worktree", request: ++newThreadRequests.current, fork: { threadId, seq } }),
    [],
  );
  const openThreadAt = useCallback((threadId: string, seq?: number) => {
    const at = seq === undefined ? {} : { at: { seq } };
    // Read aloud plays linked computers' threads too, wherever the user goes.
    const ref = pairedRef(threadId);
    setView(ref ? { kind: "peer", trustId: ref.trustId, id: ref.id, ...at } : { kind: "thread", threadId, ...at });
  }, []);
  // The open thread's parent and forks. Keyed by their JSON, so it stays the same object while other
  // threads update, and the memoized thread view and timeline don't re-render for them.
  const familyKey = currentThread ? JSON.stringify(threadFamily(threads, currentThread)) : "";
  const family = useMemo((): ThreadFamily | null => (familyKey ? JSON.parse(familyKey) : null), [familyKey]);
  const forkParent = view.kind === "new-thread" && view.fork ? threads.find((t) => t.id === view.fork!.threadId) : undefined;
  // The new-thread page is remounted, with its own draft, per project and per fork.
  const newThreadKey = view.kind === "new-thread" ? (view.fork ? forkDraftKey(view.fork.threadId, view.fork.seq) : newThreadDraftKey(view.projectId, view.issue)) : "";
  const newThreadFromTemplate = (projectId: string, templateId: string) =>
    setView({ kind: "new-thread", projectId, request: ++newThreadRequests.current, templateId });
  const visits = useRef(0);
  const openDashboard = useCallback(() => setView({ kind: "dashboard", visit: ++visits.current }), []);
  const openFromDashboard = useCallback((threadId: string) => {
    const ref=pairedRef(threadId);
    setView(ref ? {kind:"peer",trustId:ref.trustId,id:ref.id,from:"dashboard"} : {kind:"thread",threadId,from:"dashboard"});
  }, []);
  const saved = useDashboardItems(pair.error ? NO_PEERS : peers);
  const board = saved.board;
  const dashboardThreads=useMemo(()=>[...threads,...board.threads],[threads,board]);
  const stale = saved.snapshot?.stale;
  const waiting = useMemo(() => needsYou({ threads:dashboardThreads, approvals:[...approvals,...board.approvals], stale }), [dashboardThreads, board, approvals, stale]);
  /** The one count of what waits for the user, on the top bar's button and the sidebar's row. */
  const questions = linkedQuestions(pair.state ? board.legacy : undefined, !!pair.error, pair.refresh, p => bufferFor(draftsKey(p)).drafts);
  const needs = questions.needs + remainingWaiting(waiting, saved.snapshot?.actions ?? []).length
    + (saved.cards ? cardsNeeded(saved.cards) - saved.cards.waiting.filter(c => movedAnswer(c, dashboardThreads)).length : 0);
  // With nothing picked, a window wide enough for both shows the dashboard beside the sidebar.
  const atDashboard = view.kind === "dashboard" || (view.kind === "empty" && !narrow);
  /** Nothing to show there yet: how to start is more use. The dashboard is what says that saved items couldn't load. */
  const welcome = atDashboard && loaded && !questions.pending && !peers.length && !pair.error && threads.length === 0 && !saved.failed && nothingOpen(saved);
  /** Not while a reload is about to bring back a thread: that isn't a look at the dashboard. */
  const onDashboard = atDashboard && !welcome && !reopen;
  useSavedFailure(saved, onDashboard);
  const needsSettings = view.kind === "new-thread" || view.kind === "project-settings" || view.kind === "schedules" || view.kind === "settings";
  // Other pages only lack some controls without the settings, so a toast says why, once.
  const settingsReason = needsSettings || listsMissing ? undefined : settingsMissing?.reason;
  useEffect(() => {
    if (settingsReason) showError(settingsReason);
  }, [settingsReason]);
  const listsFailure = listsMissing && <LoadFailure text={`Couldn't load your projects and threads. ${listsMissing.reason}`} retry={listsMissing.retry} />;
  // Stable: ThreadView is memoized.
  const openStorageSettings = useCallback(() => setView({ kind: "settings", section: "storage", show: { row: "Disk usage" } }), []);
  useDiskWarning(openStorageSettings);
  useFailedUpdateNotice();

  // The app's keyboard shortcuts (see shortcuts.ts), read through a ref so the listener stays put.
  const onShortcut = useRef<(e: KeyboardEvent) => void>(() => {});
  onShortcut.current = (e) => {
    const shortcut = shortcutFor(e);
    if (!shortcut || (shortcut === "sidebar" && narrow)) return;
    e.preventDefault();
    // Not over a confirmation that's waiting for an answer, like Delete thread's.
    if (document.querySelector("[role=alertdialog], [role=dialog][aria-busy=true]")) return;
    if (shortcut === "palette") return setPaletteOpen((open) => !open);
    if (shortcut === "sidebar" && !sidebarShortcutApplies({ repeat: e.repeat, paletteOpen, overlay: !!document.querySelector("[role=menu], [role=dialog]") })) return;
    setPaletteOpen(false);
    if (shortcut === "sidebar") sidebarHidden.toggle();
    else if (shortcut === "settings") setView({ kind: "settings" });
    else if (shortcut === "dashboard") openDashboard();
    // As last shared while its computer can't be reached, or this would start one on another computer instead.
    else if (view.kind === "peer" && route?.kind === "full") {
      const project = projectBeside(view, route.directory);
      if (project) showPeer(project, true, view.trustId);
      else newThread(defaultProjectId);
    } else if ((currentThread && !currentThread.assistant) || currentProject) newHere(defaultProjectId);
    else newThread(defaultProjectId);
  };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => onShortcut.current(e);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Settling a thread that started others offers to settle them too.
  const threadsRef = useRef(threads);
  threadsRef.current = readable;
  useEffect(
    () =>
      onSettleRequest((threadId) => {
        const thread = threadsRef.current.find((t) => t.id === threadId);
        const children = thread ? unsettledDescendants(thread, threadsRef.current) : [];
        if (thread && children.length > 0) setSettleAsk({ thread, children });
        else void settleThreadNow(threadId);
      }),
    [],
  );
  const answerSettle = (withChildren: boolean) => {
    if (!settleAsk) return;
    setSettleAsk(null);
    // The threads as they are now: the agent may have started another since the dialog opened.
    for (const t of threadsToSettle(settleAsk.thread, threadsRef.current, withChildren)) void settleThreadNow(t.id);
  };

  // Agents on linked Macs send messages and answers here, and the assistant watches threads there, so
  // both name them. Kept while what's shown stays the same, as each pairing poll brings new objects.
  const linked = useMemo(() => linkedThreads(peers, pair.limited, (id, trustId, seq) => setView({ kind: "peer", id, trustId, ...(seq !== undefined && { at: { seq } }) })), [peers, pair.limited]);
  const elsewhere = useMemo(() => linked.elsewhere, [linked.key]);
  const threadNav = useMemo(() => ({ threads, tasks, projects: allProjects, open: openThreadAt, elsewhere }), [threads, tasks, allProjects, openThreadAt, elsewhere]);

  const openResult = (threadId: string, seq: number | null) => setView({ kind: "thread", threadId, ...(seq === null ? {} : { at: { seq } }) });

  // One object while the choices stay the same, so the memoized rows don't re-render for other settings.
  const openApps = useMemo<OpenApps | null>(() => (settings ? { editor: settings.editor, terminal: settings.terminal } : null), [settings?.editor, settings?.terminal]);

  // On a phone, the sidebar fills the screen until something is opened, which then fills it in turn.
  const showMain = !narrow || view.kind !== "empty";
  // There, the back button (and, where it's safe, a swipe right) goes back to the sidebar, or from a
  // section of Settings to the list of them.
  const main = useRef<HTMLElement>(null);
  const back = phoneBack(view);
  const goBack = () => (back.to === "dashboard" ? openDashboard() : setView({ kind: back.to === "sidebar" ? "empty" : back.to }));
  useSwipeBack(main, narrow && back.swipe, goBack);

  const seenThere = (trustId: string, id: string) => focused && view.kind === "peer" && view.trustId === trustId && !view.create && view.id === id;
  const linkedCount = linkedNeeds(macs, pair.limited, seenThere);
  // The full dashboard already counts its own approvals.
  const legacyCount = board.legacy.length
    ? linkedNeeds(macs.filter(m => m.remote && board.legacy.includes(m.remote)), pair.limited, seenThere)
    : null;
  const activitySummary = <ActivitySummary threads={threads} projects={allProjects} tasks={tasks} onOpen={(threadId) => setView({ kind: "thread", threadId })} />;
  const topStrip = (
    <>
      {/* On a phone the strip is over the sidebar, whose first row is the dashboard's. */}
      {!narrow && remoteApp && <DashboardButton needs={needs} current={atDashboard} onOpen={openDashboard} />}
      <BuildIndicator />
      {!narrow && <ComputerStats />}
      {activitySummary}
      <UsageMeter usage={usage} accounts={settings?.accounts} stopPercent={settings?.usageStopPercent ?? null} onOpenHistory={(provider) => setView({ kind: "usage-history", provider })} />
    </>
  );

  return (
    <div className="flex h-full">
      <BuildProvider peers={peers} current={view.kind === "build-slots"} onOpen={() => setView({ kind: "build-slots" })}
        onVisit={(id, trustId) => setView(trustId ? { kind: "peer", id, trustId, from: "build-slots" } : { kind: "thread", threadId: id, from: "build-slots" })}>
      <EditLengths.Provider value={editLengths}>
      <HideDefault.Provider value={settings?.hideFromComputers ?? false}>
      <QuestionDefaults.Provider value={settings?.questionModes ?? DEFAULT_QUESTION_MODES}>
      {editingLengths && settings && <LengthsDialog settings={settings} syncSettings={syncSettings} close={() => setEditingLengths(false)} />}
      <Profiler id="sidebar" onRender={onProfilerRender}>
      <aside
        id={SIDEBAR_ID}
        // Hidden, it's moved out of view at its own size, so the list keeps its scroll position in every browser.
        className={cn("relative flex shrink-0 flex-col border-r bg-sidebar sidebar-panel text-sidebar-foreground select-none", sidebarHidden.hidden && "invisible", narrow && "w-full border-r-0", narrow && showMain && "hidden")}
        style={narrow ? undefined : { width: sidebar.width, marginLeft: sidebarHidden.hidden ? -sidebar.width : undefined }}
      >
        {!narrow && <SidebarResizeHandle sidebar={sidebar} />}
        {/*
          On a phone the activity and usage strip is the top row of the thread list. iOS 26 blurs the
          top of a Home Screen web app unless a full-width, opaque fixed or sticky element sits at the
          top, whose background it then shows instead; hence sticky and bg-sidebar (as on the back
          row in <main>). Keep the computer readings in sight. Activity and usage can wrap together
          to a second line and still scroll sideways on the smallest phones.
        */}
        {narrow && (
          <div className="sticky top-0 z-10 flex min-h-8 shrink-0 flex-wrap items-center gap-x-1 bg-sidebar px-1.5 py-1 whitespace-nowrap">
            {!showMain && <ComputerStats />}
            <div className="ml-auto flex max-w-full items-center overflow-x-auto [scrollbar-width:none] *:shrink-0">
              {topStrip}
            </div>
          </div>
        )}
        {/* On a Mac the window's controls sit over the top of the sidebar, under the strip. */}
        <div className={cn("drag flex items-center gap-2 pr-2.5 pb-1.5 pl-4", narrow || !isMac ? "pt-3" : "pt-11")}>
          <Logo className="-my-1.5 -mr-1 -ml-1.5" />
          <span className="min-w-0 truncate text-sm font-semibold tracking-tight">Nimis</span>
          <span className="flex-1" />
          <IconButton label={`Search and commands (${shortcutLabel("palette")})`} onClick={() => setPaletteOpen(true)}>
            <Search />
          </IconButton>
          <IconButton label="Schedules" onClick={() => setView({ kind: "schedules" })}>
            <CalendarClock />
          </IconButton>
          <IconButton label="Settings" onClick={() => setView({ kind: "settings" })}>
            <SettingsIcon />
          </IconButton>
        </div>

        <div className="px-2.5 pt-2">
          <SearchField
            value={search}
            onChange={setSearch}
            inputRef={searchRef}
            onSubmit={() => {
              const mac = matchesByMac.find(m => m.first);
              if (!mac?.first) return;
              if (mac.host) showPeer(mac.first.threadId, false, mac.id);
              else openResult(mac.first.threadId, resultMessage(mac.first));
            }}
          />
        </div>

        <div className="px-2 pt-2">
          <DashboardRow needs={needs} current={atDashboard} onOpen={openDashboard} />
          <BuildSlotsRow />
        </div>

        {searching && (
          <nav className="flex-1 overflow-y-auto px-2 pt-2 pb-3 pointer-coarse:overscroll-none">
            {matchesByMac.map(({ id, name, host, matches, labels, rows, source, first, results }) => (
              <div key={id} className="grid gap-1 px-2 py-1 text-sm">
                <strong className="truncate text-xs text-muted-foreground">{name}</strong>
                {matches.map(p => <button className="truncate text-left" key={p.id} disabled={!!host && !host.directory?.control}
                  onClick={() => host ? showPeer(p.id, true, id) : newHere(p.id)}>+ {labels.get(p.id)}</button>)}
                {first && <SearchResults found={{ query: search.trim(), results }} threads={rows} projects={source.map(p => ({ ...p, name: labels.get(p.id) ?? p.name }))}
                  activeThreadId={host ? view.kind === "peer" && view.trustId === id ? view.id : null : openThreadId}
                  onOpen={host ? tid => showPeer(tid, false, id) : openResult} />}
              </div>
            ))}
            {localMatches && found?.failed ? <div className="px-3 py-2 text-xs"><LoadFailure {...found.failed} /></div>
              : !matchesByMac.length && <SearchResults found={localMatches ? found : null} threads={threads}
              projects={allProjects} activeThreadId={openThreadId} onOpen={openResult} />}
          </nav>
        )}
        <div className={cn("flex min-h-10 items-center justify-between pt-3 pr-2.5 pb-1 pl-4 text-xs font-medium text-muted-foreground", searching && "hidden")}>
          <div className="flex items-center gap-1">
            {recentFirst ? "Recent" : "Grouped"}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label="Recent threads first" aria-pressed={recentFirst}
                  className="aria-pressed:bg-sidebar-accent aria-pressed:text-info pointer-coarse:size-8" onClick={toggleThreadOrder}>
                  <ArrowDownWideNarrow />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{recentFirst ? "Restore manual thread order" : "Show recent threads first"}</TooltipContent>
            </Tooltip>
          </div>
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={addProject}>
            <FolderPlus /> Add project
          </Button>
        </div>
        <PrivateThreads />
        {!searching && threads.some(t => !t.assistant && !t.settledAt) && <RenameOpenThreadsButton />}

        {/* Where they'd be listed, unless the dashboard beside this says so. */}
        {!atDashboard && !searching && listsFailure && <div className="px-4 py-2 text-xs">{listsFailure}</div>}
        <nav
          ref={threadList}
          // Hidden rather than unmounted while searching, so the folds and drags in it are kept.
          className={cn("flex-1 overflow-y-auto px-2 pb-3 pointer-coarse:overscroll-none", searching && "hidden")}
        >
          {macs.map(({ id, name, host, remote }) => {
            const selected = remote ? view.kind === "peer" && view.trustId === id && !view.create ? view.id : null : openThreadId;
            const basic = pair.limited[id];
            const section = macSection({ remote, host }, basic, { projects, threads, approvals });
            const { projects: source, threads: rows } = section;
            const { decisions, unread } = sectionNeeds(section, host ? host.directory?.tasks : tasks, row => focused && selected === row.id);
            const folded = layout.flags["mac/" + id];
            return <section key={id} className="border-t border-sidebar-border py-1"
              onDragOver={e => { if (dragMac) e.preventDefault(); }}
              onDrop={e => {
                if (!dragMac) return;
                e.preventDefault();
                const ids = macs.map(m => m.id);
                const saved = layout.orders.macs ?? [];
                const all = [...saved, ...ids.filter(i => !saved.includes(i))];
                layout.order("macs", moveId(all, dragMac, id, dropPlace(e)));
                setDragMac(undefined);
              }}>
              <button draggable onDragStart={e => {
                e.dataTransfer.setData("application/x-nimis-mac", id);
                setDragMac(id);
              }} onDragEnd={() => setDragMac(undefined)}
                className="flex h-8 w-full items-center gap-1.5 rounded-md px-1 text-sm font-semibold hover:bg-sidebar-accent"
                aria-expanded={!folded} onClick={() => layout.flag("mac/" + id, !folded)}>
                <ChevronRight className={cn("size-3.5 shrink-0", !folded && "rotate-90")}/>
                <span className="truncate">{name}</span>
                {folded && !!unread && <span className="ml-auto text-xs text-info">{unread} unread</span>}
                {folded && !!decisions && <span className={cn("text-xs text-warning", !unread && "ml-auto")}>{decisions} pending</span>}
              </button>
              {remote && <MacStatus layout={layout} state={remote} limited={basic} folded={!!folded}
                selected={selected} open={tid => showPeer(tid, false, id)} />}
              {!folded && source && <MacRows key={host?.directory?.grant} mac={id} host={host} layout={layout} recentFirst={recentFirst}
                source={source} rows={rows} tasks={host ? host.directory?.tasks ?? {} : tasks}
                openThreadId={selected}
                live={host ? livePeer : undefined} focused={focused}
                settings={settings} openApps={openApps} titling={titling}
                renamingId={host ? null : renamingId} setRenamingId={setRenamingId} setView={setView}
                open={host ? tid => showPeer(tid, false, id) : openThreadAt}
                newThread={host ? pid => showPeer(pid, true, id) : newHere} />}
            </section>;
          })}
        </nav>
      </aside>
      </Profiler>

      <CodexModels.Provider value={peerId ? peerModels : codexModels}>
      <ThreadNavContext.Provider value={threadNav}>
      <Profiler id="main" onRender={onProfilerRender}>
      <main ref={main} className={cn("relative flex min-w-0 flex-1 flex-col", !welcome && "page-panel", !showMain && "hidden")}>
        {narrow && view.kind !== "empty" && (
          // Sticky and opaque so iOS 26 shows its colour at the top rather than blurring (see the strip in the sidebar).
          <div className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center border-b bg-background px-1.5 py-1">
            <Button variant="ghost" size="sm" onClick={goBack}>
              <ChevronLeft /> {back.label}
            </Button>
            <BuildIndicator />
            {view.kind === "dashboard" ? (
              <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2">
                <ComputerStats />
                {activitySummary}
              </div>
            ) : back.to !== "dashboard" && <DashboardButton needs={needs} current={false} onOpen={openDashboard} className="mr-1 ml-auto h-8" />}
          </div>
        )}
        {view.kind === "build-slots" && <BuildSlotsPage />}
        {onDashboard && (
          <DashboardPage extra={board.connected ? board.live : undefined} questions={questions} projects={[...allProjects,...board.projects]} threads={dashboardThreads} waiting={waiting} saved={saved} tasks={{...tasks,...board.tasks}} settings={settings} loadRemoteImages={loadRemoteImages}
            loaded={loaded} failure={listsFailure} visit={view.kind === "dashboard" ? view.visit : undefined} linked={legacyCount}
            peers={board.legacy} peerError={!!pair.error} onPeer={(trustId, id) => setView({ kind: "peer", id, trustId, from: "dashboard" })} onOpen={openFromDashboard} />
        )}
        {atDashboard && reopen && listsFailure && <div className="m-auto p-5 text-sm">{listsFailure}</div>}
        {!settings && needsSettings && (
          <div className="m-auto p-5 text-sm">
            {settingsMissing ? <LoadFailure text={`Couldn't load your settings. ${settingsMissing.reason}`} retry={settingsMissing.retry} /> : <p role="status">Loading…</p>}
          </div>
        )}
        {welcome && (
          <div className="page-card m-auto flex flex-col items-center gap-1.5 p-6 text-center">
            <Logo className="-mt-3 mb-0.5 size-16" />
            <h1 className="text-lg font-semibold tracking-tight">Pick up a thread</h1>
            <p className="mb-3 max-w-85 text-muted-foreground">{sidebarHidden.hidden ? "Show the sidebar to choose a thread, or start a new one." : "Choose a thread in the sidebar or start a new one."}</p>
            {projects[0].id !== NO_PROJECT && (
              <Button onClick={() => newHere(projects[0].id)}><Plus /> New thread in {projects[0].name}</Button>
            )}
            <Button variant="outline" onClick={() => newThread(NO_PROJECT)}><Plus /> New thread without a project</Button>
          </div>
        )}
        {view.kind === "thread" && currentThread && (
          <ThreadView
            key={view.threadId}
            thread={currentThread}
            acknowledgeReply={focused && !!attentionSettings}
            automaticReading={autoReadAllowed(attentionSettings, currentThread)}
            repo={projects.find((p) => p.id === currentThread.projectId)?.githubRepo ?? null}
            projectPath={projects.find((p) => p.id === currentThread.projectId)?.path}
            titling={titling.has(view.threadId)}
            compacting={compacting.has(view.threadId)}
            approvals={threadApprovals}
            tasks={tasks[view.threadId]}
            usage={usage}
            settings={settings}
            loadRemoteImages={loadRemoteImages}
            commands={threadCommands}
            focus={view.at}
            family={family}
            onFork={forkThread}
            onOpenThread={openThreadAt}
            onOpenStorage={openStorageSettings}
          />
        )}
        {!!connected.length && view.kind === "new-thread" && !view.fork && !view.issue && !view.templateId &&
          <RunOn peers={connected} local={projects} localId={view.projectId} here={newHere} there={(id, trust) => showPeer(id, true, trust)} />}
        {view.kind === "peer" && (route?.kind === "full" ? <>
          {view.create && !view.fork && <RunOn peers={connected.includes(route.peer) ? connected : [...connected, { ...route.peer, directory: route.directory }]} local={projects} remoteId={view.id} trustId={view.trustId} here={newHere} there={(id, trust) => showPeer(id, true, trust)} />}
          <QuestionDrafts.Provider value={pairedQuestions}>
            {!sharedPages ? <>
            {route.peer.online && <p role="status" className="mx-auto max-w-3xl px-5 pt-4 text-center text-xs text-muted-foreground md:pt-10">{machineName(route.peer)} runs an older Nimis, so this page is simpler than on this computer. To use everything from here, update it under Settings → Devices → Versions and updates.</p>}
            <PairedConversation key={[route.peer.trustId, route.directory.grant, view.create, view.id].join("/")}
              settings={settings}
              view={view} state={route.peer} drafts={pairedDrafts} directory={route.directory} open={showPeer} error={pair.error} onStatus={setLivePeer} />
            </> : view.create ? settings && (
              <PairedNewThread key={[route.peer.trustId, view.id].join("/")} peer={route.peer} directory={route.directory} error={pair.error} open={openBeside}
                projectId={view.id} fork={view.fork} request={view.request ?? 0} settings={settings} />
            ) : (
              <PairedThread key={[route.peer.trustId, view.id].join("/")} peer={route.peer} directory={route.directory} error={pair.error} open={openBeside}
                id={view.id} focus={view.at} settings={settings} attentionSettings={attentionSettings} loadRemoteImages={loadRemoteImages}
                commands={threadCommands} onStatus={setLivePeer} onFork={forkBeside} onOpenReading={openThreadAt} />
            )}
          </QuestionDrafts.Provider>
        </> : route?.kind === "limited" ? (
          <QuestionDrafts.Provider value={pairedQuestions}>
            <LimitedThread key={[route.peer.trustId, route.thread.id].join("/")} state={route.peer} view={route.view} stale={route.stale}
              thread={route.thread} />
          </QuestionDrafts.Provider>
        ) : route?.kind === "loading"
          ? <p role="status" className="m-auto p-5 text-sm text-muted-foreground">Loading thread…</p>
          : <p role="status" className="m-auto max-w-md p-5 text-center text-sm">{peer && !peer.online ? view.create ? `Can’t reach ${machineName(peer)}. You can start a thread there once it’s back. What you typed is kept until then.` : `Can’t reach ${machineName(peer)}, where this thread is. It opens once that computer is back.` : "Paired thread unavailable. Check the connection and thread access on the owning computer."}</p>)}
        {view.kind === "new-thread" && settings && currentProject && (
          <NewThread
            key={newThreadKey}
            draftKey={newThreadKey}
            project={currentProject}
            workspace={view.workspace}
            request={view.request}
            issue={view.issue}
            fork={view.fork && { thread: forkParent, seq: view.fork.seq }}
            template={view.templateId ? templates.find((t) => t.id === view.templateId) : undefined}
            templates={templates}
            templatesLoaded={templatesLoaded}
            retryTemplates={retryTemplates}
            syncTemplate={syncTemplate}
            projects={registered}
            settings={settings}
            usage={usage}
            upsertThread={upsertThread}
            onCreated={(t, stillHere) => {
              const show = () => setView({ kind: "thread", threadId: t.id });
              // Copying big files can take minutes: someone who's moved on isn't pulled back to it.
              if (stillHere) show();
              else toast.success(`Started ${t.title}`, { action: { label: "Open", onClick: show } });
            }}
          />
        )}
        {view.kind === "project-tasks" && currentProject && <ProjectTasks key={currentProject.id} project={currentProject}
          startIssue={issue => {
            const projectId = currentProject.id;
            const key = newThreadDraftKey(projectId, issue.ref);
            const kept = drafts.get(key), fresh = issuePrompt(issue);
            if (!kept) drafts.set(key, fresh);
            else if (kept !== fresh) toast.info("Opened the draft you saved for this issue.", { duration: 15_000, action: { label: "Start over", onClick: () => {
              // As it is now: it may have been changed since, or sent.
              const replaced = drafts.get(key);
              if (!replaced) return;
              drafts.set(key, fresh);
              toast.info("Replaced your draft with the issue's text.", { duration: 15_000, action: { label: "Undo", onClick: () => drafts.set(key, replaced) } });
            } } });
            setView({ kind: "new-thread", projectId, issue: issue.ref, request: ++newThreadRequests.current });
          }} />}
        {view.kind === "project-settings" && currentProject && settings && <ProjectSettings settings={settings} syncProject={syncProject} key={view.projectId} project={currentProject} threads={threads} onOpenThread={(threadId) => setView({ kind: "thread", threadId })} onOpenStorage={openStorageSettings} />}
        {view.kind === "schedules" && settings && (
          <SchedulesView
            templates={templates}
            templatesLoaded={templatesLoaded}
            retryTemplates={retryTemplates}
            projects={projects}
            threads={threads}
            settings={settings}
            defaultProjectId={defaultProjectId}
            openThread={(threadId) => setView({ kind: "thread", threadId })}
          />
        )}
        {view.kind === "settings" && settings && (
          <SettingsView
            settings={settings}
            onPlan={Object.values(usage).some((u) => !!u?.windows.length)}
            syncSettings={syncSettings}
            usage={usage}
            projects={registered}
            threads={threads}
            view={view}
            onSection={(section, show) => setView({ kind: "settings", section, show })}
            onOpenThread={(threadId) => setView({ kind: "thread", threadId })}
            onOpenPeer={(id, trustId) => showPeer(id, false, trustId)}
            desktops={pair}
            onOpenProject={(projectId) => setView({ kind: "project-settings", projectId })}
            onOpenUsageHistory={() => setView({ kind: "usage-history", provider: settings?.providers[0] ?? "claude" })}
          />
        )}
        {view.kind === "usage-history" && (
          <FormPage title="Usage history" subtitle={HISTORY_SUBTITLES[view.provider]}>
            <UsageHistoryView accounts={settings?.accounts} provider={view.provider} onProviderChange={(provider) => setView({ kind: "usage-history", provider })} onOpenThread={(threadId) => setView({ kind: "thread", threadId })} />
          </FormPage>
        )}
      </main>
      </Profiler>
      </ThreadNavContext.Provider>
      <SettleChildrenDialog tasks={settleAsk && isPaired(settleAsk.thread.id) ? pairedTasks(peers) : tasks} request={settleAsk} onSettle={answerSettle} onCancel={() => setSettleAsk(null)} />

      {/*
        Drag strip across the top of the window (Electron). Last in the page on purpose: Electron
        applies drag and no-drag areas in document order, whatever the stacking, so the headers
        below, which reach up under the strip, would otherwise mark the usage meter a drag area again.
        On a phone it sits in the sidebar instead (above).
      */}
      {!narrow && (
        <div
          className="drag fixed inset-x-0 top-[env(safe-area-inset-top)] z-10 flex h-8 items-center justify-end gap-2 bg-background page-strip pr-[calc(0.5rem+env(safe-area-inset-right))]"
          // Elsewhere there are no window controls to clear, so the sidebar runs to the top and the strip starts beside it.
          style={isMac ? undefined : { left: sidebarHidden.hidden ? 0 : sidebar.width }}
        >
          {isMac && !sidebarHidden.hidden && <span className="pointer-events-none absolute inset-y-0 left-[env(safe-area-inset-left)] -z-10 border-r bg-sidebar sidebar-strip" style={{ width: sidebar.width }} />}
          <SidebarToggle sidebar={sidebarHidden} linkedNeeds={linkedCount} />
          {/* Scrolls sideways when there's no room, rather than pushing the toggle over the sidebar. */}
          <div className="flex h-full min-w-0 items-center gap-2 overflow-x-auto px-1 whitespace-nowrap [scrollbar-width:none] *:shrink-0">{topStrip}</div>
        </div>
      )}

      <RemovedNotice projects={projects} />
      <PerfOverlay context={() => `${threads.filter((t) => isBusy(t.status)).length} of ${threads.length} threads working, ${view.kind} view.`} />

      <Profiler id="palette" onRender={onProfilerRender}>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        projects={projects}
        threads={threads}
        currentThread={currentThread ?? peerThread?.thread}
        threadCommands={threadCommands}
        titling={peerThread && view.kind === "peer" && directory?.sidebar?.titling.includes(view.id) ? new Set([peerThread.thread.id]) : titling}
        compacting={peerThread?.page?.compacting ? new Set([peerThread.thread.id]) : compacting}
        tasks={tasks}
        attention={paletteOpen ? waiting.map((w) => w.thread) : []}
        openDashboard={openDashboard}
        isSeen={isSeen}
        settings={settings}
        threadSettings={peerThread?.page ? settings && withOwnerSettings(settings, peerThread.page.settings) : settings}
        defaultProjectId={view.kind === "peer" ? null : defaultProjectId}
        openThread={(threadId) => setView({ kind: "thread", threadId })}
        newThread={newHere}
        newThreadFromTemplate={newThreadFromTemplate}
        templates={templates}
        openSettings={() => setView({ kind: "settings" })}
        openSetting={(section, show) => setView({ kind: "settings", section, show })}
        openUsageHistory={() => setView({ kind: "usage-history", provider: settings?.providers[0] ?? "claude" })}
        sidebar={narrow ? null : sidebarHidden}
      />
      </Profiler>
      </CodexModels.Provider>
      </QuestionDefaults.Provider>
      </HideDefault.Provider>
      </EditLengths.Provider>
      </BuildProvider>
    </div>
  );
}

/** What linked computers' threads are running, by the ids this one knows them by. */
const pairedTasks = (peers: readonly DesktopState[]): Record<string, TaskCounts> =>
  Object.fromEntries(peers.flatMap((p) => Object.entries(p.directory?.tasks ?? {}).map(([id, tasks]) => [pairedId(p.trustId!, id), tasks])));

const projectEdits = new Map<string, Autosave<Project>>();


function ProjectSettings({
  settings,
  syncProject,
  project,
  threads,
  onOpenThread,
  onOpenStorage,
}: {
  project: Project;
  threads: Thread[];
  onOpenThread: (threadId: string) => void;
  onOpenStorage: () => void;
  settings: Settings;
  syncProject: (id: string, change: Partial<Project>) => Promise<void>;
}) {
  const [queue] = useState(() => {
    if (!projectEdits.has(project.id)) projectEdits.set(project.id, new Autosave<Project>(showError));
    return projectEdits.get(project.id)!;
  });
  const { patch } = useEdits(queue);
  useEffect(() => queue.flush, [queue]);
  // Show only the confirmed privacy choice. A failed opt-out must never look like saving stopped.
  const [savingImages, setSavingImages] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const setImages = async (saveCodexImages: boolean) => {
    setSavingImages(true);
    setSaveError(false);
    try {
      await syncProject(project.id, { saveCodexImages });
    } catch (error) {
      setSaveError(true);
      showError(error);
    } finally {
      setSavingImages(false);
    }
  };
  const set = <K extends "name" | "setupScript" | "defaults">(key: K, value: Project[K]) =>
    queue.edit(project, key, value, async change => {
      if (change.name !== undefined && !change.name.trim()) throw new Error("Enter a project name.");
      await syncProject(project.id, change);
    }, key, key === "setupScript" ? null : 350);
  const [removing, setRemoving] = useState(false);

  return (
    <FormPage title={project.name} subtitle={<span className="font-mono text-xs">{project.path}</span>}>
      <Card className="gap-0 py-0">
        <SettingRow id="project-name" title="Name" description="Shown in the sidebar.">
          <Input id="project-name" value={patch.name ?? project.name} onChange={(e) => set("name", e.target.value)} />
        </SettingRow>
        <SettingRow
          id="setup-script"
          stacked
          title="Worktree setup script"
          description={
            <>
              Runs in each new worktree before Claude starts, through your login shell. Available:{" "}
              {SETUP_ENV.map((v) => (
                <code key={v} className="mr-1 inline-block rounded border bg-muted px-1 font-mono text-[11px]">
                  {v}
                </code>
              ))}
            </>
          }
        >
          <Textarea
            id="setup-script"
            onBlur={queue.flush}
            rows={6}
            className="font-mono text-xs"
            placeholder={'pnpm install\ncp "$NIMIS_PROJECT_ROOT/.env" .'}
            value={patch.setupScript ?? project.setupScript}
            onChange={(e) => set("setupScript", e.target.value)}
          />
        </SettingRow>
      </Card>
      <Card className="gap-0 py-0">
        <SettingRow compact id="save-codex-images" title="Automatically save Codex views to the gallery"
          description={<span id="save-codex-images-description">Keep future local images viewed by the main Codex agent in any thread in this project, including files outside the project. PNG, JPEG, GIF or WebP up to 8 MB. Agents can save selected dashboard previews even when this is off. Copies stay until thread deletion, even after removal from a card.</span>}>
          <Checkbox id="save-codex-images" aria-describedby="save-codex-images-description" disabled={savingImages} checked={project.saveCodexImages ?? false} onCheckedChange={v => void setImages(v === true)} />
          {savingImages && <span role="status" className="ml-2 text-xs">Saving…</span>}
        </SettingRow>
        {saveError && <p role="alert" className="px-4 pb-3 text-sm text-destructive">Couldn’t confirm the change. Check your connection and try again.</p>}
      </Card>
      <Heading>New threads</Heading>
      <ProjectThreadDefaults value={patch.defaults ?? project.defaults ?? {}} settings={settings} onChange={value => set("defaults", value)} />
      <AutosaveStatus queue={queue} />

      <ProjectStorageCard project={project} threads={threads} onOpenThread={onOpenThread} onOpenStorage={onOpenStorage} />

      <Card className="gap-0 py-0">
        <div className="flex items-center gap-6 px-4.5 py-4">
          <div className="min-w-0 flex-1">
            <div className="font-medium">Remove project</div>
            <p className="mt-0.5 text-xs text-muted-foreground">Removes the project and its threads from Nimis. Files and worktrees on disk are left alone.</p>
          </div>
          <Button variant="outline" className="text-destructive" onClick={() => setRemoving(true)}>
            Remove
          </Button>
        </div>
      </Card>

      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {project.name}?</AlertDialogTitle>
            <AlertDialogDescription>Nimis removes the project’s threads. Workers in other projects remain. Files and worktrees stay on disk.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => window.nimis.removeProject(project.id).catch(showError)}>
              Remove project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </FormPage>
  );
}
