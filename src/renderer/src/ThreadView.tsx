import { CLEANUP_QUEUED, NO_PROJECT, queueHeld, TURN_BOUNDARY_KINDS } from "@shared/types";
import { useCodexModels } from "./codexModels";
import { AlarmClock, AlarmClockOff, ArrowRightLeft, Bot, ChevronDown, CircleCheck, Cpu, Ellipsis, FileDiff, GitBranch, GitFork, GitPullRequestArrow, Globe, HardDrive, Images, MessageCircleQuestion, MessageSquare, Monitor, Pencil, Sparkles, Trash2, TriangleAlert, Undo2, UserRound } from "lucide-react";
import { memo, Profiler, type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAsked } from "./dashboardItems";
import { toast } from "sonner";
import {
  type ApprovalRequest,
  snoozeLabel,
  modelLabel,
  type ProviderUsage,
  type Settings,
  type TaskCounts,
  type Thread,
  type ThreadQueue,
  isBusy,
  isSettingUp,
  turnSource,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { accountLabel, accountsOf, isExisting, threadAccount } from "@shared/accounts";
import { agentName, capabilities, type ProviderId, providerLabel } from "@shared/providers";
import { AlreadyShown, errorText, NoAnswer, showError } from "./errors";
import { Lockable } from "./Lockable";
import { offered, type PairedHost } from "./pairedApi";
import { LinkChips, LinksContext } from "./Links";
import { jiraSites } from "./linkView";
import { BrowserPanel, useBrowserPanel } from "./BrowserPanel";
import { DevServerChips } from "./DevServers";
import { SubagentPanel, type SubagentPanelTargets, useOpenSubagent } from "./Subagents";
import { type ThreadCommands } from "./CommandPalette";
import { showIdleCompactNotice } from "./compaction";
import { CompactNotice } from "./CompactNotice";
import { joinsTurn, preferredAction } from "./composerActions";
import { Composer } from "./Composer";
import { type DiffQuote, readQuotes, saveQuotes, withoutQuotes } from "./diffQuotes";
import { type MessageRef, replyBlock } from "@shared/messageRefs";
import { ChangeCounts } from "./ChangeCounts";
import { ChangesPanel } from "./ChangesPanel";
import { SideChatPanel } from "./SideChat";
import { useTurnChanges } from "./turnChanges";
import { browserOpenedItself, fitPanels, type PanelChange, type PanelId, panelActionLabel, panelLayout, showPanel, type ThreadTab, togglePanel, usePanelOpen, usePanelPlacement, useThreadTab } from "./panelLayout";
import { useChangeTotals } from "./changeTotals";
import { AssistantMemory } from "./AssistantMemory";
import { AssistantTracking } from "./AssistantTracking";
import { silentReplySequence } from "./alerts";
import { INDICATOR_TEXT, indicatorLabel, ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";
import { resumeWaitText } from "./status";
import { OpenInMenuItems } from "./OpenIn";
import { QuestionSubmenu } from "./QuestionMode";
import { CommitPrDialog } from "./CommitPr";
import { QueuePanel } from "./QueuePanel";
import { drafts, quotesDraftKey, replyDraftKey, threadDraftKey, useDraft } from "./drafts";
import { StartedBy } from "./ThreadRefs";
import { IconButton } from "./FormParts";
import { folderName } from "./DiskCleanup";
import { SwitchProviderDialog } from "./SwitchProvider";
import { ThreadStorageDialog } from "./Storage";
import { cleanupBlocked, cleanupText, EditLengths, ThreadTitle, TitleInput, wakeText } from "./Sidebar";
import { useQueueLoad, useThreadEvents } from "./state";
import { touchScreen, useNoRoomBeside } from "./narrow";
import { RoleReviewProviders } from "./Templates";
import { timeAgoPhrase, useMinuteTick } from "./time";
import { type MessageFocus, Timeline } from "./Timeline";
import { removeReply } from "./replyDraft";
import { listenForEscape } from "./chatEscape";
import { focusAtEnd, holdsKeys, shouldFocusComposer, SIDE_CHAT, typingSideChat } from "./typeToFocus";
import { ReadAloudBar } from "./ReadAloud";
import { UsageStopBanner } from "./UsageMeter";
import { onProfilerRender } from "./perfMonitor";
import { forkPoints } from "@shared/forks";
import { rollbackPoints, undoableRollback } from "@shared/rollback";
import { RollBackDialog } from "./RollBack";
import { type ForkRef, type ThreadFamily } from "./forkView";
import {
  switchChoice,
  regenerateTitle,
  settleThread,
  snoozeChoices,
  snoozeThread,
  unsettleThread,
  unsnoozeThread,
} from "./threadActions";
import { queuedResends } from "./timelineItems";

const TAB_LABELS: Record<ThreadTab, { label: string; icon: ReactNode }> = {
  chat: { label: "Chat", icon: <MessageSquare /> },
  changes: { label: "Changes", icon: <FileDiff /> },
  browser: { label: "Browser", icon: <Globe /> },
  sideChat: { label: "Side chat", icon: <MessageCircleQuestion /> },
  agent: { label: "Sub-agent", icon: <Bot /> },
};

/** Switches the thread between its chat and the panels open in tabs of their own. */
function ThreadTabs({ tabs, shown, onShow }: { tabs: ThreadTab[]; shown: ThreadTab; onShow: (tab: ThreadTab) => void }) {
  return (
    <ToggleGroup type="single" variant="outline" size="sm" className="no-drag" value={shown} onValueChange={(v) => v && onShow(v as ThreadTab)} aria-label="Tabs">
      {tabs.map((t) => (
        <ToggleGroupItem key={t} value={t} className="h-7 gap-1.5 px-2.5 text-xs [&_svg]:size-3.5!" title={TAB_LABELS[t].label}>
          {TAB_LABELS[t].icon}
          {/* Icons alone unless the view is wide, to leave room for the title and the buttons beside them. */}
          <span className="@max-[900px]:sr-only">{TAB_LABELS[t].label}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/**
 * Memoized: the app re-renders on every thread's updates, and this only needs to for its own.
 */
export const ThreadView = memo(function ThreadView({
  thread,
  acknowledgeReply,
  automaticReading,
  repo,
  projectPath,
  titling,
  compacting,
  approvals,
  tasks,
  usage,
  settings,
  loadRemoteImages,
  commands,
  focus,
  family,
  onFork,
  onOpenThread,
  onOpenReading = onOpenThread,
  onOpenStorage,
  host,
}: {
  thread: Thread;
  acknowledgeReply: boolean;
  automaticReading: boolean;
  /** The project's GitHub repository, which links' refs are shown relative to. */
  repo: string | null;
  /** The project's folder, to tell a thread that runs in another without a worktree of its own (see main/sessionImport.ts). */
  projectPath: string | undefined;
  titling: boolean;
  /** Whether the thread's session is compacting its conversation right now. */
  compacting: boolean;
  approvals: ApprovalRequest[];
  /** What the thread's session is running: sub-agents, background commands… */
  tasks: TaskCounts | undefined;
  /** Each provider's plan usage, for those that reported any (an API key login reports none). */
  usage: ProviderUsage;
  settings: Settings | null;
  loadRemoteImages: boolean;
  /** Filled in with what the command palette can do to this thread. */
  commands: RefObject<ThreadCommands | null>;
  /** A message to scroll to, from a search result. */
  focus?: MessageFocus;
  /** The thread it was forked from, and its forks. */
  family: ThreadFamily | null;
  /** Starts a fork of the thread after the reply at `seq`. */
  onFork: (projectId: string, threadId: string, seq: number) => void;
  /** Opens a thread, at a message if `seq` is given. */
  onOpenThread: (threadId: string, seq?: number) => void;
  /** Opens the thread being read aloud, which can be on another computer than this one's. */
  onOpenReading?: (threadId: string) => void;
  /** Opens Settings' storage section. */
  onOpenStorage?: () => void;
  /** The linked computer the thread is on, or undefined for one on this computer. */
  host?: PairedHost;
}) {
  const codexModels = useCodexModels();
  const { events, loaded, missing, gaps, retry, loadOutput } = useThreadEvents(thread.id, showError, settings?.collapseToolCalls);
  const silentSeq = silentReplySequence(thread, loaded && acknowledgeReply, events.at(-1));
  useEffect(() => {
    if (silentSeq !== undefined) void window.nimis.markThreadSeen(thread.id, silentSeq).catch(() => {});
  }, [thread.id, silentSeq, thread.activityAt]);
  // The replies it can be forked after; the latest is what the header's Fork forks from.
  const { forkSeqs, latestForkPoint } = useMemo(() => {
    // Not the assistant: a fork would be a thread in its project, which holds only the assistant.
    const seqs = capabilities(thread.provider).fork && !thread.assistant && thread.projectId !== NO_PROJECT ? forkPoints(events, thread.provider).map((p) => p.seq) : [];
    return { forkSeqs: new Set(seqs), latestForkPoint: seqs.at(-1) ?? null };
  }, [events, thread.provider, thread.assistant, thread.projectId]);
  const forkAt = useCallback((seq: number) => onFork(thread.projectId, thread.id, seq), [onFork, thread.projectId, thread.id]);
  const root = useRef<HTMLDivElement>(null);
  const noRoomBeside = useNoRoomBeside(root);
  const narrow = noRoomBeside ?? false;
  const browser = useBrowserPanel(thread.id);
  const [changesOpen, setChangesOpen] = usePanelOpen("changes", thread.id);
  const changeTotals = useChangeTotals(thread.id);
  // Each panel sits beside the chat or in a tab of its own (see panelLayout).
  const [changesPlacement, setChangesPlacement] = usePanelPlacement("changes");
  const [browserPlacement, setBrowserPlacement] = usePanelPlacement("browser");
  const [sideChatPlacement, setSideChatPlacement] = usePanelPlacement("sideChat");
  const [sideChatOpen, setSideChatOpen] = usePanelOpen("sideChat", thread.id);
  const [agentPlacement, setAgentPlacement] = usePanelPlacement("agent");
  const [openAgent, setOpenAgent] = useOpenSubagent(thread.id);
  // Where Timeline renders the open sub-agent, once its panel is on screen.
  const [agentTargets, setAgentTargets] = useState<SubagentPanelTargets | null>(null);
  const [tab, setTab] = useThreadTab(thread.id);
  const imagesButton = useRef<HTMLButtonElement>(null);
  const [imagesOpen, setImagesOpen] = useState(false);
  // Without room beside the chat, as on a phone, the panels always open in tabs.
  const panelState = fitPanels({
    changesOpen,
    browserOpen: browser.open,
    sideChatOpen,
    agentOpen: openAgent !== null,
    changes: changesPlacement,
    browser: browserPlacement,
    sideChat: sideChatPlacement,
    agent: agentPlacement,
    tab,
  }, narrow);
  const turns = useTurnChanges(thread.id);
  // The replies it can be rolled back to, and the rollback it can undo: ones whose files are kept.
  const { rollbackSeqs, undoSeq } = useMemo(() => {
    const kept = new Map(turns?.map((t) => [t.seq, t.problem === null]));
    const last = undoableRollback(events);
    return {
      rollbackSeqs: new Set(kept.size ? rollbackPoints(events, thread.provider).flatMap((p) => (kept.get(p.resultSeq) ? [p.seq] : [])) : []),
      undoSeq: last !== null && kept.has(last) ? last : null,
    };
  }, [events, turns, thread.provider]);
  const [rollingBack, setRollingBack] = useState<{ seq: number; undo: boolean } | null>(null);
  const rollBackTo = useCallback((seq: number) => setRollingBack({ seq, undo: seq === undoSeq }), [undoSeq]);
  // What the changes panel shows (see ChangesPanel), until it's hidden.
  const [pickedChanges, pickChanges] = useState("");
  const apply = (change: PanelChange) => {
    if (change.changesOpen !== undefined) setChangesOpen(change.changesOpen);
    if (change.changesOpen === false) pickChanges("");
    if (change.browserOpen !== undefined) browser.setOpen(change.browserOpen);
    if (change.sideChatOpen !== undefined) setSideChatOpen(change.sideChatOpen);
    if (change.agentOpen === false) setOpenAgent(null);
    if (change.tab !== undefined) setTab(change.tab);
  };
  const showChanges = (open: boolean) => apply(showPanel(panelState, "changes", open));
  const openTurnNow = useRef((_seq: number) => {});
  openTurnNow.current = (seq) => {
    pickChanges(turnSource(seq));
    showChanges(true);
  };
  const onOpenTurn = useCallback((seq: number) => openTurnNow.current(seq), []);
  const showBrowser = (open: boolean) => apply(showPanel(panelState, "browser", open));
  const openLocalNow = useRef((_url: string) => {});
  openLocalNow.current = (url) => {
    showBrowser(true);
    void window.nimis.navigateBrowser(thread.id, { kind: "url", url }).catch(showError);
  };
  const onOpenLocal = useCallback((url: string) => openLocalNow.current(url), []);
  /** Opens a sub-agent's chat in its panel. Kept stable through a ref, so the memoized Timeline doesn't re-render. */
  const openSubagentNow = useRef((_toolUseId: string) => {});
  openSubagentNow.current = (toolUseId: string) => {
    setOpenAgent(toolUseId);
    apply(showPanel(panelState, "agent", true));
  };
  const onOpenAgent = useCallback((toolUseId: string) => openSubagentNow.current(toolUseId), []);
  /** Moves a panel beside the chat or into a tab, showing it there. */
  const place = (id: PanelId, inTab: boolean) => {
    const placement = inTab ? "tab" : "side";
    ({ changes: setChangesPlacement, browser: setBrowserPlacement, sideChat: setSideChatPlacement, agent: setAgentPlacement })[id](placement);
    apply(showPanel({ ...panelState, [id]: placement }, id, true));
  };
  // Opening the side chat puts the cursor in it. One left open beside the chat doesn't take it when you come back.
  const openingSideChat = useRef(false);
  useEffect(() => {
    openingSideChat.current = false;
  });
  /** Closes the side chat for good. Another panel opening over it only hides it. */
  const endSideChat = () => {
    apply(showPanel(panelState, "sideChat", false));
    void window.nimis.closeSideChat(thread.id).catch((err) =>
      showError(err instanceof NoAnswer ? err : new Error(`The side chat was only hidden, not discarded. ${errorText(err)}`)));
  };
  const toggle = (id: PanelId) => {
    const { action, change } = togglePanel(panelState, id);
    if (id === "sideChat" && action === "hide") return endSideChat();
    openingSideChat.current = id === "sideChat";
    apply(change);
  };
  const panels = panelLayout(panelState);
  const measured = noRoomBeside !== null;
  /** The panel on screen: beside the chat, or in place of it on its own tab. None until it's known which. */
  const panel = !measured ? null : panels.shown === "chat" ? panels.side : panels.shown;
  // Leaves the chat on screen, and the browser free to close with its page.
  useEffect(() => {
    if (browser.open) apply(browserOpenedItself(panelState, measured));
  }, [measured, browser.open]);
  // A tab whose panel closed by itself (the page closed, even while the thread was off screen) is
  // forgotten, so it doesn't come back on screen when the panel reopens. Not before the browser's
  // state has loaded, when it only looks closed.
  useEffect(() => {
    if (browser.known && panels.shown !== tab) setTab(panels.shown);
  }, [browser.known, panels.shown, tab]);
  const showPicked = (picked: string) => {
    pickChanges(picked);
    showChanges(true);
  };
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  const [commitPrOpen, setCommitPrOpen] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<ProviderId | null>(null);
  useEffect(() => setSwitchingTo(null), [thread.provider]);
  /** The header's More button, where the focus goes back to when Delete's confirmation closes. */
  const moreButton = useRef<HTMLButtonElement>(null);
  const [removeWorktree, setRemoveWorktree] = useState(true);
  const [removing, setRemoving] = useState(false);
  const jiraSite = settings?.jiraSite ?? "";
  const linksContext = useMemo(
    () => ({ repo, links: thread.links, jiraSites: jiraSites(jiraSite, thread.links), threadId: thread.id, loadRemoteImages }),
    [repo, thread.links, jiraSite, thread.id, loadRemoteImages],
  );

  const busy = isBusy(thread.status);
  // The thread on screen never waits on the user: they're looking at it.
  const indicator = threadIndicator(thread.status, false, tasks);
  const settingUp = isSettingUp(thread.status);
  // A worktree thread without its worktree (never created, or removed) has nowhere safe to run.
  const stranded = thread.workspace === "worktree" && !thread.worktreePath && !settingUp;
  const canCompose = !thread.assistantDisabled && !stranded && !removing && !host?.viewOnly;
  // Contact with a linked computer can come and go, so what's being typed there stays open meanwhile.
  const locked = removing || !!host?.blocked;
  /** Another message would be sent twice if the last one did arrive. */
  const unsure = !!host?.unconfirmed;
  const canSend = canCompose && !settingUp && !locked;

  // Kept with the draft, so leaving the thread doesn't drop them from an unsent message.
  const quotesKey = quotesDraftKey(thread.id);
  const [savedQuotes] = useDraft(quotesKey);
  const quotes = useMemo(() => readQuotes(savedQuotes), [savedQuotes]);
  const asked = useAsked(thread, tasks);
  const addQuotes = (added: DiffQuote[]) => drafts.save(quotesKey, { text: saveQuotes([...readQuotes(drafts.get(quotesKey)), ...added]) });
  const removeQuotes = useCallback((sent: DiffQuote[]) => {
    if (sent.length) drafts.save(quotesKey, { text: saveQuotes(withoutQuotes(readQuotes(drafts.get(quotesKey)), sent)) });
  }, [quotesKey]);

  // Opening the thread puts the cursor in the composer, unless
  // something else is taking keys (a title being renamed, a queued message being edited, a dialog).
  // Not on a touch screen, where it would bring up the keyboard over the thread you came to read.
  const composer = useRef<HTMLTextAreaElement>(null);
  const panelStart = useRef<HTMLDivElement>(null);
  /** Where focus goes in a tab once a notice above its panel is gone: the side chat's box, or else before the panel. */
  const focusPanel = () => {
    const start = panelStart.current;
    const box = touchScreen() ? null : start?.parentElement?.querySelector<HTMLElement>(`${SIDE_CHAT} textarea`);
    (box ?? start)?.focus();
  };
  const draftReply = useCallback((text: string) => {
    if (!composer.current || composer.current.readOnly || composer.current.disabled) return;
    const key = threadDraftKey(thread.id);
    drafts.save(key, drafts.withAnswer(key, text));
    composer.current.focus();
  }, [thread.id]);
  const queueLoad = useQueueLoad(thread.id);
  const { queue } = queueLoad;
  const resend = useCallback((uuid: string) => window.nimis.resendMessage(thread.id, uuid).then(() => true, (err: unknown) => {
    if (!(err instanceof AlreadyShown)) showError(err);
    return false;
  }), [thread.id]);
  const replyTo = useCallback((ref: MessageRef) => {
    drafts.set(replyDraftKey(thread.id), replyBlock(ref));
    composer.current?.focus();
  }, [thread.id]);
  const chat = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (canCompose && composer.current && !touchScreen() && !holdsKeys(document.activeElement)) focusAtEnd(composer.current);
  }, [canCompose]);

  // A queued turn can replace the current one without an idle render.
  const boundary = (withUser: boolean) => events.findLast(({ event }) => !("agent" in event && event.agent) &&
    TURN_BOUNDARY_KINDS.includes(event.kind) && (withUser || event.kind !== "user"))?.seq ?? 0;
  const lastMessage = boundary(true);
  useEffect(() => {
    if (panels.shown !== "chat" || !chat.current || !composer.current) return;
    return listenForEscape(chat.current, composer.current, () => removeReply(thread.id));
  }, [panels.shown, thread.id]);

  // Typing anywhere else in the thread goes to the composer, or in the side chat to its own box, so you don't have to click it first.
  // Capture phase, so the control that had focus never acts on the key (see shouldFocusComposer).
  useEffect(() => {
    let clicked: Element | null = null;
    const onPointerDown = (e: PointerEvent) => {
      clicked = e.target instanceof Element ? e.target.closest(SIDE_CHAT) : null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const el = typingSideChat(target === document.body ? null : target, clicked)?.querySelector("textarea") ?? composer.current;
      // Not while another tab hides the chat.
      if (!el || el.disabled || !el.offsetParent) return;
      const { key, ctrlKey, metaKey, isComposing } = e;
      if (!shouldFocusComposer({ key, ctrlKey, metaKey, isComposing, target })) return;
      // Focusing during keydown sends the key's character to the composer.
      focusAtEnd(el);
      // Keep the key from the control that had focus; with none, leave it for document-level hotkeys.
      if (target && target !== document.body) e.stopPropagation();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
  // What the command palette can do here, kept current as the browser panel opens and closes.
  useEffect(() => {
    commands.current = { threadId: thread.id, turnBoundary: lastMessage, queue, rename: () => setRenaming(true), switchProvider: setSwitchingTo, browserAction: togglePanel(panelState, "browser").action, toggleBrowser: () => toggle("browser") };
  });
  useEffect(
    () => () => {
      if (commands.current?.threadId === thread.id) commands.current = null;
    },
    [commands, thread.id],
  );

  // On a linked computer Steer is a choice of its own, so what waits in the queue doesn't matter.
  const joins = host ? !!host.canSteer : joinsTurn(thread, compacting, queue);
  const preferred = preferredAction(settings, thread.assistant);
  const composerPlaceholder = () => {
    if (removing) return "Deleting this thread…";
    if (host?.offline) return "You can send this once the connection is back…";
    if (host?.unconfirmed) return "Check on your last message before sending another…";
    if (settingUp && !queueHeld(queue)) return "Queue a follow-up for after the first turn…";
    if (stranded) return "This thread has no worktree to run in. Delete it and start a new thread.";
    if (thread.settledAt !== null) return "Reply to take this thread back from settled…";
    if (thread.snoozedUntil !== null && !busy) return "Reply to bring this thread back from snoozed…";
    if (joins && preferred === "steer") return `Add to what ${agentName(thread.provider)} is doing…`;
    return busy || settingUp ? `Queue a follow-up (sent once ${queueHeld(queue) ? "the queue resumes" : "this turn ends"})…` : `Reply to ${agentName(thread.provider)}…`;
  };

  const remove = async () => {
    setRemoving(true);
    try {
      const { keptBranch } = await window.nimis.deleteThread(thread.id, thread.worktreePath != null && removeWorktree);
      if (keptBranch) toast.info(`Kept the branch ${keptBranch}: it has commits that aren't merged.`);
    } catch (err) {
      showError(err);
      setRemoving(false);
    }
  };

  return (
    // The browser panel, when open, takes a column beside the timeline and composer.
    <div ref={root} className="@container grid h-full min-h-0 grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_minmax(0,1fr)_auto]">
      {/* In a narrow view the title gets a row of its own, with the tabs and buttons on the next. */}
      <header className={cn("drag col-span-2 flex items-center gap-4 border-b pt-9 pr-4 pb-3 pl-6 max-md:pt-2 max-md:pr-2 max-md:pl-4", narrow && "flex-wrap gap-1")}>
        <div className={cn("flex min-w-0 flex-1 flex-col gap-1", narrow && "mb-1 basis-full")}>
          {renaming ? (
            <TitleInput thread={thread} onDone={() => setRenaming(false)} className="h-7 max-w-140 text-[15px] font-semibold" />
          ) : (
            <div className="flex h-7 min-w-0 items-center">
              {/* Rename is also in the More menu, for the keyboard and touch. */}
              <h1
                className={cn("no-drag flex min-w-0 text-[15px] font-semibold tracking-tight", !locked && "cursor-text")}
                onDoubleClick={() => !locked && setRenaming(true)}
                title={locked ? undefined : "Double-click to rename"}
              >
                <ThreadTitle thread={thread} titling={titling} />
              </h1>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-muted-foreground pointer-coarse:gap-y-2.5 [&_svg]:size-3.25 [&_svg]:shrink-0">
            <span
              className={cn("flex items-center gap-1.5 font-medium", INDICATOR_TEXT[indicator])}
              title={thread.status === "error" ? (thread.error ?? undefined) : undefined}
            >
              <ThreadStatusIcon indicator={indicator} />
              {indicatorLabel(thread, indicator, tasks, host?.name)}
            </span>
            {host && (
              <span className={cn("flex min-w-0 items-center gap-1.5 font-medium", host.blocked ? "text-warning" : "text-info")} title={`This thread runs on ${host.name}`}>
                <Monitor />
                <span className="truncate">{host.name}</span>
                {host.viewOnly && "· View only"}
                {host.offline && "· Offline"}
              </span>
            )}
            {thread.parentId && <StartedBy parentId={thread.parentId} />}
            {thread.branch ? (
              <span className="flex min-w-0 items-center gap-1.5 font-mono" title="Branch">
                <GitBranch />
                <span className="truncate">{thread.branch}</span>
              </span>
            ) : (
              <span className="flex items-center gap-1.5" title={thread.cwd}>
                <HardDrive />
                {thread.projectId === NO_PROJECT ? "No project" : !projectPath || thread.cwd === projectPath ? "Project folder" : folderName(thread.cwd)}
              </span>
            )}
            {changeTotals && changeTotals.files > 0 && (
              <button
                className="no-drag touch-target relative flex items-center gap-1.5 hover:text-foreground"
                title={`${changeTotals.files} ${changeTotals.files === 1 ? "file" : "files"} changed since the branch started. Click to see the changes.`}
                onClick={() => showPicked("")}
              >
                <FileDiff />
                <ChangeCounts totals={changeTotals} />
              </button>
            )}
            <button type="button" className="no-drag touch-target relative flex items-center gap-1.5 hover:text-foreground"
              ref={imagesButton} disabled={!loaded} aria-haspopup="dialog" onClick={() => setImagesOpen(true)}>
              <Images /> Images
            </button>
            <DevServerChips ports={thread.listeningPorts} machine={host?.name} locked={locked} onOpen={onOpenLocal} />
            {thread.model && (
              <span className="flex items-center gap-1.5" title="Model">
                <Cpu />
                {busy && !thread.activeSettings && "Selected "}
                {modelLabel(thread.activeSettings ? thread.activeSettings.model ?? "Default" : thread.model, codexModels)}
              </span>
            )}
            {accountsOf(thread.provider, settings?.accounts).length > 1 && (
              <span className="flex min-w-0 items-center gap-1.5" title={`${providerLabel(thread.provider)} account. ${isExisting(threadAccount(thread)) ? `Whoever ${agentName(thread.provider)} is signed in as in your terminal.` : "A thread stays on its account."}`}>
                <UserRound className="shrink-0" />
                <span className="sr-only">{providerLabel(thread.provider)} account:</span>
                <span className="max-w-40 truncate">{accountLabel(threadAccount(thread), settings?.accounts)}</span>
              </span>
            )}
            {/* On a plan, usage is measured against limits rather than in dollars. */}
            {!usage[threadAccount(thread)]?.windows.length && thread.costUsd > 0 && <span className="tabular-nums">${thread.costUsd.toFixed(2)}</span>}
            {/* What an assistant remembers and follows is only on its own computer. */}
            {thread.assistantId && offered(thread.id, "getAssistantMemory") && <AssistantMemory key={thread.id} assistantId={thread.assistantId} threadId={thread.id} openThread={onOpenThread} />}
            {thread.assistant && offered(thread.id, "getAssistantTracking") && <AssistantTracking thread={thread} />}
            {family && <ForkLinks family={family} onOpenThread={onOpenThread} />}
            {thread.projectId !== NO_PROJECT && <LinkChips threadId={thread.id} links={thread.links} repo={repo} locked={locked} />}
          </div>
        </div>
        {panels.tabs.length > 1 && <ThreadTabs tabs={panels.tabs} shown={panels.shown} onShow={setTab} />}
        {(["changes", "browser", "sideChat"] as const).map((id) => {
          if (id === "changes" && thread.projectId === NO_PROJECT) return null;
          // Neither is shared to view.
          if (id !== "changes" && host?.viewOnly) return null;
          const { action } = togglePanel(panelState, id);
          return (
            <IconButton key={id} label={id === "sideChat" && action === "hide" ? "Close side chat" : panelActionLabel(action, TAB_LABELS[id].label.toLowerCase())} onClick={() => toggle(id)} className={cn(action !== "show" && "bg-accent text-foreground")}>
              {TAB_LABELS[id].icon}
            </IconButton>
          );
        })}
        {!thread.assistant && thread.projectId !== NO_PROJECT && (
          <IconButton label="Commit & PR" onClick={() => setCommitPrOpen(true)} disabled={settingUp || locked}>
            <GitPullRequestArrow />
          </IconButton>
        )}
        {thread.assistant ? null : thread.settledAt === null ? (
          <IconButton label="Settle thread" onClick={() => void settleThread(thread.id)} disabled={settingUp || locked}>
            <CircleCheck />
          </IconButton>
        ) : (
          <IconButton label="Unsettle thread" onClick={() => void unsettleThread(thread.id)} disabled={locked}>
            <Undo2 />
          </IconButton>
        )}
        <ThreadMenu
          thread={thread}
          titling={titling}
          settings={settings}
          locked={locked}
          // Not the assistant, whose forks would be threads in its own project (see forkSeqs).
          fork={capabilities(thread.provider).fork && !thread.assistant && thread.projectId !== NO_PROJECT ? (latestForkPoint === null ? null : () => forkAt(latestForkPoint)) : undefined}
          onRename={() => setRenaming(true)}
          onDelete={() => setDeleting(true)}
          onSwitch={setSwitchingTo}
          onStorage={() => setStorageOpen(true)}
          triggerRef={moreButton}
        />
      </header>

      {/* Kept mounted (its scroll, the composer's draft) while another tab hides it. Files dropped anywhere on it go to the composer. */}
      <div ref={chat} tabIndex={-1} className={cn("relative col-start-1 row-span-2 row-start-2 grid min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_fit-content(min(100%,max(100%-8rem,14.25rem)))]", panels.shown !== "chat" && "hidden")}>
        <LinksContext.Provider value={linksContext}>
          <RoleReviewProviders.Provider value={settings?.providers}>
          <Profiler id="timeline" onRender={onProfilerRender}>
          <Timeline
            assistantId={thread.assistant && offered(thread.id, "inspectReplyMemory") ? thread.assistantId : undefined}
            autoReadAllowed={automaticReading}
            threadId={thread.id}
            agent={agentName(thread.provider)}
            loaded={loaded}
            missing={missing}
            gaps={gaps}
            onRetry={retry}
            onError={showError}
            loadOutput={loadOutput}
            events={events}
            approvals={approvals}
            running={busy}
            waiting={thread.resumeWait && resumeWaitText(thread.resumeWait, host?.name)}
            compacting={compacting}
            settingUp={settingUp}
            focus={focus}
            gallery={imagesOpen ? (source) => {
              setImagesOpen(false);
              if (source?.agent) onOpenAgent(source.agent);
              else if (source) setTab("chat");
              else requestAnimationFrame(() => imagesButton.current?.focus());
            } : undefined}
            forkSeqs={locked ? NO_SEQS : forkSeqs}
            forks={family?.forks ?? NO_FORKS}
            onFork={forkAt}
            rollbackSeqs={locked ? NO_SEQS : rollbackSeqs}
            undoSeq={locked ? null : undoSeq}
            onRollBack={rollBackTo}
            turns={turns}
            onOpenTurn={onOpenTurn}
            onDraftReply={canCompose ? draftReply : undefined}
            onReply={canCompose ? replyTo : undefined}
            onResend={canCompose && !locked && !unsure ? resend : undefined}
            queuedResends={queuedResends(queue)}
            onOpenLocal={onOpenLocal}
            onOpenThread={onOpenThread}
            openAgent={openAgent}
            onOpenAgent={onOpenAgent}
            agentPanel={panel === "agent" ? agentTargets : null}
            title={thread.title}
            asked={asked}
            collapseToolCalls={settings?.collapseToolCalls}
            intermediateText={settings?.intermediateText}
            readAloud={!!settings?.readAloud}
          />
          </Profiler>
          </RoleReviewProviders.Provider>
        </LinksContext.Provider>

        {/* Leaves the chat 8rem, unless the text box needs it. When space is short the queue shrinks first.
            The top padding is room for the text box's focus ring, which this would clip. The bottom's is on the
            text box itself, so it's kept when there's more here than fits. */}
        <div className="flex min-h-0 flex-col overflow-y-auto px-6 pt-1 max-md:px-3">
          <div className="see-through mx-auto flex min-h-0 w-full max-w-3xl flex-col">
            {host && <HostNotices host={host} focus={() => touchScreen() || composer.current?.focus()} />}
            <Lockable locked={locked}>
            {thread.settledAt !== null && <SettledBanner thread={thread} settings={settings} queue={queue} />}
            {thread.settledAt === null && thread.snoozedUntil !== null && <SnoozedBanner thread={thread} />}
            {thread.assistantDisabled && <p className="mb-2 text-sm text-muted-foreground">Assistant disabled. Turn it on in Settings → Assistant{host && ` on ${host.name}`} to continue.</p>}
            </Lockable>
            {/* Its attachments and their links are the thread's computer's. */}
            <LinksContext.Provider value={linksContext}>
            <QueuePanel key={thread.id} locked={locked} codex={thread.provider === "codex"} threadId={thread.id} load={queueLoad} busy={busy || settingUp} waiting={thread.resumeWait && resumeWaitText(thread.resumeWait, host?.name)} canSend={canSend} onError={showError} />
            </LinksContext.Provider>
            <UsageStopBanner provider={thread.provider} account={threadAccount(thread)} accounts={settings?.accounts} usage={usage} stopPercent={settings?.usageStopPercent ?? null} machine={host?.name} />
            {showIdleCompactNotice(thread.provider, thread.assistant, settings?.assistantHandoff) && (
              <CompactNotice threadId={thread.id} events={events} show={capabilities(thread.provider).compact && !busy && !compacting && canSend && thread.settledAt === null} />
            )}
            <ReadAloudBar threadId={thread.id} onOpenThread={onOpenReading} />
            {host?.viewOnly ? (
              <p className="shrink-0 pb-5 text-center text-xs text-muted-foreground max-md:pb-3">{host.name} only shares its threads to view. Reply there.</p>
            ) : (
            <div className="shrink-0 pb-5 max-md:pb-3">
            <Profiler id="composer" onRender={onProfilerRender}>
            <Composer
              turnBoundary={lastMessage}
              turn={boundary(false)}
              queue={queue}
              activeSettings={thread.activeSettings} permissionChange={thread.permissionChange}
              model={thread.model} provider={thread.provider} sessionId={thread.sessionId}
              threadId={thread.id}
              permissionMode={thread.permissionMode}
              effort={thread.effort}
              busy={busy}
              joinsTurn={joins}
              preferred={preferred}
              settingUp={settingUp}
              waiting={thread.status === "awaiting-approval"}
              canSend={canCompose}
              held={locked || unsure}
              locked={locked}
              placeholder={composerPlaceholder()}
              // Not where the placeholder says a message would bring the thread back.
              suggestion={busy || thread.settledAt !== null || thread.snoozedUntil !== null ? undefined : thread.suggestedReply}
              textareaRef={composer}
              assistant={thread.assistant}
              voice={!!settings && settings.voiceModel !== "off"}
              readAloud={!!settings?.readAloud}
              dropZone={chat}
              quotes={quotes}
              removeQuotes={removeQuotes}
            />
            </Profiler>
            </div>
            )}
          </div>
        </div>
      </div>
      {panel && (
        <div className={cn("row-span-2 row-start-2 flex min-h-0 flex-col", panels.shown === "chat" ? "col-start-2" : "col-span-2 col-start-1")}>
          {/* The chat, which has them otherwise, is out of sight. */}
          {host && panels.shown !== "chat" && (
            <>
              <div className="px-3 pt-2 empty:hidden"><HostNotices host={host} focus={focusPanel} /></div>
              {/* Takes focus when a notice goes. The panel itself can't: clicking its text would focus it, and typing and scrolling go by that. Its focus outline only shows if it has a height. */}
              <div ref={panelStart} tabIndex={-1} role="group" aria-label={TAB_LABELS[panel].label} className="h-px" />
            </>
          )}
          <div className="flex min-h-0 flex-1">
          {panel === "changes" ? (
            <ChangesPanel onQuote={host?.viewOnly ? undefined : (added) => {
              addQuotes(added);
              setTab("chat");
              requestAnimationFrame(() => composer.current?.focus());
            }} thread={thread} locked={locked} offline={!!host?.offline} unsure={unsure} turns={turns} picked={pickedChanges} onPick={pickChanges} tab={panels.shown === "changes"} onPlacement={narrow ? undefined : (inTab) => place("changes", inTab)} onHide={() => showChanges(false)} />
          ) : panel === "sideChat" ? (
            <LinksContext.Provider value={linksContext}>
              <SideChatPanel
                threadId={thread.id}
                agent={agentName(thread.provider)}
                tab={panels.shown === "sideChat"}
                focus={openingSideChat.current || panels.shown === "sideChat"}
                onSend={canCompose ? (text) => {
                  setTab("chat");
                  requestAnimationFrame(() => draftReply(text));
                } : undefined}
                onPlacement={narrow ? undefined : (inTab) => place("sideChat", inTab)}
                onClose={endSideChat}
              />
            </LinksContext.Provider>
          ) : panel === "agent" ? (
            <SubagentPanel
              tab={panels.shown === "agent"}
              onTargets={setAgentTargets}
              onPlacement={narrow ? undefined : (inTab) => place("agent", inTab)}
              onHide={() => apply(showPanel(panelState, "agent", false))}
            />
          ) : (
            <BrowserPanel
              threadId={thread.id}
              state={browser.state}
              missing={browser.missing}
              tab={panels.shown === "browser"}
              onPlacement={narrow ? undefined : (inTab) => place("browser", inTab)}
              onHide={() => showBrowser(false)}
              onError={showError}
            />
          )}
          </div>
        </div>
      )}

      {commitPrOpen && <CommitPrDialog thread={thread} onClose={() => setCommitPrOpen(false)} />}
      {rollingBack && <RollBackDialog thread={thread} {...rollingBack} onClose={() => setRollingBack(null)} />}
      {switchingTo && settings && <SwitchProviderDialog thread={thread} to={switchingTo} settings={settings} onClose={() => setSwitchingTo(null)} />}
      <ThreadStorageDialog thread={thread} open={storageOpen} onOpenChange={setStorageOpen} onOpenStorage={onOpenStorage} />
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            moreButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this thread?</AlertDialogTitle>
            <AlertDialogDescription className="max-h-60 overflow-y-auto wrap-anywhere">
              "{thread.title}" and its history will be removed from Nimis{host && ` on ${host.name}`}.
              {thread.projectId === NO_PROJECT && <> Saved files will remain in {thread.cwd}.</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {thread.worktreePath && (
            <div className="flex items-start gap-2.5">
              <Checkbox id="remove-worktree" checked={removeWorktree} onCheckedChange={(v) => setRemoveWorktree(v === true)} className="mt-0.5" />
              <Label htmlFor="remove-worktree" className="flex-col items-start gap-1 font-normal">
                Also remove the worktree and branch
                <span className="text-xs text-muted-foreground">
                  If that would lose work (uncommitted changes, commits on a detached HEAD, a rebase in progress), nothing is deleted. A branch with unmerged commits is kept.
                  Ignored files, such as .env and reports, are deleted too.
                </span>
              </Label>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Delete thread
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
});

/** Why nothing can be done to a linked computer's thread now, above its composer. */
export function HostNotices({ host, focus }: { host: PairedHost; /** Where the cursor goes when the button that had it goes. */ focus: () => void }) {
  const row = (text: string, action?: ReactNode) => (
    <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs">
      <TriangleAlert className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 basis-60 wrap-anywhere">{text}</span>
      {action}
    </div>
  );
  return (
    <>
      {host.notice && row(host.notice)}
      {/* There's nothing to check it against until the computer is back. */}
      {host.unconfirmed && row(host.unconfirmed.text, <Button size="xs" variant="outline" disabled={host.offline} onClick={() => { host.unconfirmed!.onChecked(); focus(); }}>I’ve checked</Button>)}
    </>
  );
}

const NO_FORKS: ForkRef[] = [];
const NO_SEQS: ReadonlySet<number> = new Set();

/** In a thread's header: the thread it was forked from, and its forks. */
function ForkLinks({ family, onOpenThread }: { family: ThreadFamily; onOpenThread: (threadId: string, seq?: number) => void }) {
  const { parent, forks } = family;
  return (
    <>
      {parent === "deleted" && (
        <span className="flex items-center gap-1.5" title="The thread this one was forked from has been deleted">
          <GitFork />
          Forked from a deleted thread
        </span>
      )}
      {parent && parent !== "deleted" && (
        <button className="no-drag flex min-w-0 items-center gap-1.5 hover:text-foreground" title="Open the reply this thread was forked from" onClick={() => onOpenThread(parent.id, parent.seq)}>
          <GitFork />
          <span className="truncate">Forked from {parent.title}</span>
        </button>
      )}
      {forks.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="no-drag flex items-center gap-1.5 hover:text-foreground" title="Threads forked from this one">
              <GitFork />
              {forks.length} {forks.length === 1 ? "fork" : "forks"}
              <ChevronDown className="size-3!" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-80">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Forked from this thread</DropdownMenuLabel>
            {forks.map((f) => (
              <DropdownMenuItem key={f.id} onSelect={() => onOpenThread(f.id)}>
                <GitFork />
                <span className="truncate">{f.title}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

/**
 * The header's More menu: the thread's less frequent actions, so the header keeps only the panels
 * and Settle up front. `fork` is undefined where a thread can't be forked, null until it has a reply
 * to fork from.
 */
export function ThreadMenu({
  thread,
  titling,
  settings,
  locked,
  fork,
  onRename,
  onDelete,
  onSwitch,
  onStorage,
  triggerRef,
}: {
  thread: Thread;
  titling: boolean;
  settings: Settings | null;
  /** Nothing can be done to it now. */
  locked: boolean;
  fork: (() => void) | null | undefined;
  onRename: () => void;
  onDelete: () => void;
  /** Asks to continue the thread on this provider. */
  onSwitch: (to: ProviderId) => void;
  /** Shows what the thread keeps on disk. */
  onStorage: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const editLengths = useContext(EditLengths);
  const switchTo = switchChoice(thread, settings);
  // Rename and Delete put the focus in a field or a dialog, so they wait until the menu has handed
  // the focus back to its button; otherwise the menu would take it back from them as it closed.
  const afterClose = useRef<(() => void) | null>(null);
  const away = (action: () => void) => () => {
    afterClose.current = action;
  };
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button ref={triggerRef} variant="ghost" size="icon-sm" aria-label="More actions" className="no-drag text-muted-foreground">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>More actions</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        className="w-56"
        onCloseAutoFocus={() => {
          const action = afterClose.current;
          afterClose.current = null;
          // Radix focuses the button only once this handler returns.
          if (action) requestAnimationFrame(action);
        }}
      >
        <DropdownMenuItem onSelect={away(onRename)} disabled={locked}>
          <Pencil /> Rename
        </DropdownMenuItem>
        {/* The assistant keeps its name. */}
        {!thread.assistant && (
          <DropdownMenuItem onSelect={() => void regenerateTitle(thread.id)} disabled={titling || locked}>
            <Sparkles /> Regenerate name
          </DropdownMenuItem>
        )}
        {fork !== undefined && (
          <DropdownMenuItem onSelect={() => fork?.()} disabled={fork === null || locked}>
            <GitFork /> {thread.provider === "codex"
              ? (fork === null ? "Fork (needs a recorded final answer)" : "Fork from the latest eligible reply")
              : (fork === null ? "Fork (once a turn has finished)" : "Fork from the latest reply")}
          </DropdownMenuItem>
        )}
        {switchTo && (
          <DropdownMenuItem onSelect={away(() => onSwitch(switchTo))} disabled={locked}>
            <ArrowRightLeft /> Continue in {providerLabel(switchTo)}…
          </DropdownMenuItem>
        )}
        {/* A settled thread is already out of the way. */}
        {thread.settledAt === null &&
          (thread.snoozedUntil === null ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={locked}>
                <AlarmClock /> Snooze
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-36">
                {snoozeChoices(settings).map((m) => (
                  <DropdownMenuItem key={m} onSelect={() => void snoozeThread(thread.id, m)}>
                    {snoozeLabel(m)}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem onSelect={editLengths}>Edit lengths…</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem onSelect={() => void unsnoozeThread(thread.id)} disabled={locked}>
              <AlarmClockOff /> Unsnooze
            </DropdownMenuItem>
          ))}
        {thread.settledAt === null && offered(thread.id, "setQuestionMode") && <QuestionSubmenu thread={thread} menu="dropdown" disabled={locked} />}
        <OpenInMenuItems threadId={thread.id} apps={settings} menu="dropdown" folder={thread.cwd} disabled={locked} />
        <DropdownMenuItem onSelect={away(onStorage)} disabled={locked}>
          <HardDrive /> Storage…
        </DropdownMenuItem>
        {!thread.assistant && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={away(onDelete)} disabled={locked}>
              <Trash2 /> Delete thread…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Above a snoozed thread's composer: when it comes back. */
function SnoozedBanner({ thread }: { thread: Thread }) {
  return (
    <div className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
      <AlarmClock className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">Snoozed · {wakeText(thread, true)}</span>
      <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void unsnoozeThread(thread.id)}>
        <AlarmClockOff /> Unsnooze
      </Button>
    </div>
  );
}

/** Above a settled thread's composer: when it was settled and what cleanup will do. */
function SettledBanner({ thread, settings, queue }: { thread: Thread; settings: Settings | null; queue: ThreadQueue | null }) {
  // Its own tick: ThreadView is memoized, so the app's minute tick doesn't reach it.
  useMinuteTick();
  const reason = cleanupBlocked(thread, settings);
  const cleanup = cleanupText(thread, settings, true);
  // The queue itself says so sooner than the reason, which only the next cleanup sets or clears.
  const queued = queue ? queue.items.length > 0 : reason === CLEANUP_QUEUED;
  const blocked = reason === CLEANUP_QUEUED ? null : reason;
  return (
    <div className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
      {blocked ? <TriangleAlert className="size-3.5 shrink-0 text-warning" /> : <CircleCheck className="size-3.5 shrink-0" />}
      <span className="min-w-0 flex-1">
        Settled {timeAgoPhrase(thread.settledAt!)}
        {blocked ? (
          <span className="text-warning"> · Not cleaned up: {blocked}</span>
        ) : (
          cleanup && <> · {queued ? "Won't be cleaned up while messages are queued" : cleanup}</>
        )}
      </span>
      <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void unsettleThread(thread.id)}>
        <Undo2 /> Unsettle
      </Button>
    </div>
  );
}
