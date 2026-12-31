import { BuildPosition } from "./BuildQueue";
import { operationId } from "@/operationId";
import { ThreadPin } from "./ThreadPin";
import { ASSISTANT_ORDER, organize, threadPinKey, useLayout } from "./sidebarLayout";
import { type DesktopState, type SidebarAction } from "@shared/desktop";
import { NO_PROJECT } from "@shared/types";
import { AlarmClock, AlarmClockOff, ChevronRight, CircleCheck, Pin, ListChecks, Pencil, Plus, SlidersHorizontal, Sparkles, TriangleAlert, Undo2 } from "lucide-react";
import { createContext, type CSSProperties, type DragEvent, Fragment, memo, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  cleanupDueAt,
  snoozeLabel,
  type ChangeTotals,
  type Project,
  type Settings,
  type TaskCounts,
  type Thread,
  isBusy,
  isSettingUp,
} from "@shared/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { providerLabel } from "@shared/providers";
import { showError } from "./errors";
import { RowLinks } from "./Links";
import { linksLine } from "./linkView";
import { machineName } from "./pairedApi";
import { count as countOf, isWorking, waitingOnUser } from "./activity";
import { ChangeCounts } from "./ChangeCounts";
import { useChangeTotals } from "./changeTotals";
import { Badge } from "@/components/ui/badge";
import { AttentionBadge, statusLabel, TONE } from "./status";
import { indicatorLabel, ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";
import { type DropPlace, moveId } from "./reorder";
import { type OpenApps } from "@shared/openIn";
import { OpenInMenuItems } from "./OpenIn";
import { QuestionSubmenu } from "./QuestionMode";
import { SettleChildrenDialog } from "./ThreadRefs";
import { ancestorIds, descendants, projectLabels, recentActivity, rollUp, type ThreadNode, unsettledDescendants } from "./threadTree";
import { IconButton } from "./FormParts";
import { clockTime, timeAgo } from "./time";
import {
  autoSettleDefault,
  setHideFromComputers,
  threadHidden,
  regenerateTitle,
  setAutoSettle,
  settleThread,
  snoozeChoices,
  snoozeThread,
  threadAutoSettles,
  unsettleThread,
  unsnoozeThread,
} from "./threadActions";
// Provider marks from Simple Icons v13.21.0.
import claudeLogo from "../../../assets/claude.svg";
import openaiLogo from "../../../assets/openai.svg";
import type { View } from "./App";

/** A length of time, roughly: "12m", "5h", "3d". */
function shortDuration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / (60 * 24))}d`;
}

/** When a settled thread will be cleaned up, in a few words, or null if it won't be. */
type CleanupSettings = Pick<Settings, "cleanUpAfterHours">;
export function cleanupText(thread: Thread, settings: CleanupSettings | null, long = false): string | null {
  const due = settings && cleanupDueAt(thread, settings);
  if (!due) return null;
  const left = due - Date.now();
  if (left <= 0) return long ? "Cleans up any moment now" : "soon";
  return long ? `Cleans up in ${shortDuration(left)}` : `in ${shortDuration(left)}`;
}

/** Why cleanup kept a settled thread, while cleanup still applies to it. */
export function cleanupBlocked(thread: Thread, settings: CleanupSettings | null): string | null {
  return thread.cleanupBlocked && settings && cleanupDueAt(thread, settings) !== null ? thread.cleanupBlocked : null;
}

/** When a snoozed thread comes back, in a few words: "in 2h", "soon". */
export function wakeText(thread: Thread, long = false): string {
  const left = thread.snoozedUntil! - Date.now();
  if (long) return `Back ${clockTime(thread.snoozedUntil!)}${left > 0 ? ` (in ${shortDuration(left)})` : ""}`;
  return left <= 0 ? "soon" : `in ${shortDuration(left)}`;
}

/** A thread's title, shimmering while nimis generates a new one. */
export function ThreadTitle({ thread, titling, className }: { thread: Thread; titling: boolean; className?: string }) {
  const textClass = cn("truncate", className);
  return titling ? (
    <Shimmer as="span" className={textClass} duration={1.6}>
      {thread.title}
    </Shimmer>
  ) : <span className={textClass}>{thread.title}</span>;
}

/** Edits a thread's title in place. Saving it empty hands naming back to nimis. */
export function TitleInput({ thread, onDone, className, save }: { save?: (value: string) => void; thread: Thread; onDone: () => void; className?: string }) {
  // Compare with the title the field opened with: a generated one may arrive while it's open.
  const [initial] = useState(thread.title);
  const [value, setValue] = useState(initial);
  const cancelled = useRef(false);
  return (
    <Input
      className={className}
      aria-label="Thread name"
      placeholder="Empty to let Nimis name it"
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        onDone();
        if (!cancelled.current && value.trim() !== initial) {
          if (save) save(value);
          else window.nimis.renameThread(thread.id, value).catch(showError);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          // Finishing puts the focus on the sidebar row, which this same press would then open.
          e.preventDefault();
          e.currentTarget.blur();
        }
        if (e.key === "Escape") {
          cancelled.current = true;
          e.currentTarget.blur();
        }
      }}
    />
  );
}

/** What's being dragged in the sidebar; an assistant by its home's id. A thread can only move among its own project's threads. */
type Dragging = { kind: "project"; id: string } | { kind: "assistant"; id: string } | { kind: "thread"; id: string; projectId: string };

/** Where a dragged item would land: before or after the item with this id. */
type DropTarget = { id: string; place: DropPlace };

/** The half of the element under the pointer. */
export function dropPlace(e: DragEvent<HTMLElement>): DropPlace {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/** The line that shows where a dragged item will land. */
function DropLine({ place }: { place: DropPlace }) {
  return <span className={cn("pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary", place === "before" ? "-top-px" : "-bottom-px")} />;
}

/** What a linked Mac says of one of its threads, for its row. Not set for this Mac's own threads. */
interface LinkedRow {
  /** It can only be opened from here. */
  readOnly?: boolean;
  /** What it changed. */
  linkedTotals?: ChangeTotals;
  /** That computer's name. */
  computer?: string;
}

/** Drag-and-drop wiring for a sidebar row that can be reordered. */
interface RowDrag {
  /** This row is the one being dragged. */
  dragging: boolean;
  /** Something is being dragged, so the row's hover action mustn't catch the drop. */
  anyDragging: boolean;
  dropPlace: DropPlace | null;
  onDragStart: (e: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDrop: (e: DragEvent<HTMLElement>) => void;
}

/**
 * A thread in the sidebar: opens it on click, with a right-click menu and an action shown on hover in
 * place of `trailing`. The second line shows the provider, changes, links and `trailing`.
 */
function SidebarThreadRow(props: {
  thread: Thread;
  /** The project's GitHub repository, which links are shown relative to. */
  repo: string | null;
  projectName?: string;
  titling: boolean;
  active: boolean;
  renaming: boolean;
  actions: RowActions;
  icon: ReactNode;
  trailing: string | null;
  /** Lines of the row's tooltip; empty ones are left out. */
  tooltip: (string | null)[];
  menu: ReactNode;
  action?: { label: string; icon: ReactNode; onClick: () => void };
  /** Settled threads are shown fainter. */
  dimmed?: boolean;
  /** The thread is waiting on the user: it stands out, with why in place of `trailing`. */
  attention?: boolean;
  preview?: string;
  pinned?: boolean;
  drag?: RowDrag;
  /** How deep it's nested under the threads that started it (see threadTree.ts). */
  depth?: number;
} & LinkedRow) {
  const { thread, drag, readOnly } = props;
  const action = readOnly ? undefined : props.action;
  const localTotals = useChangeTotals(thread.id);
  const totals = props.actions.linked ? props.linkedTotals : localTotals;
  const indent = nestedIndent(props.depth);
  // The keyboard keeps its place after the row's menu closes, and after renaming.
  const row = useRef<HTMLButtonElement>(null);
  const wasRenaming = useRef(props.renaming);
  useEffect(() => {
    const finished = wasRenaming.current && !props.renaming;
    wasRenaming.current = props.renaming;
    if (!finished) return;
    // Later, because a click or Tab that ends the renaming hasn't moved the focus to its target yet.
    const timer = setTimeout(() => {
      if (document.activeElement === document.body) row.current?.focus({ preventScroll: true });
    });
    return () => clearTimeout(timer);
  }, [props.renaming]);
  if (props.renaming) {
    return (
      <div className="flex h-7.5 items-center gap-2.5 pr-1 pl-6.5" style={indent}>
        {props.icon}
        <TitleInput thread={thread} save={props.actions.save} onDone={props.actions.renameDone} className="h-6.5 px-1.5 text-sm" />
      </div>
    );
  }
  const hideOnHover = action && "group-hover/row:invisible";
  const trailing = props.attention ? (
    <AttentionBadge thread={thread} className={cn("ml-auto shrink-0", hideOnHover)} />
  ) : (
    props.trailing && <span className={cn("ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground/70", hideOnHover)}>{props.trailing}</span>
  );
  const recentRow = props.projectName !== undefined;
  // On narrow Recent rows, leave the status line room for the project, links and approval badge.
  const counts = totals?.files ? <ChangeCounts totals={totals} className="gap-0.5 text-[10.5px] opacity-75 dark:opacity-100" /> : null;
  const provider = providerLabel(thread.provider);
  return (
    <div className="group/row relative">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            ref={row}
            className={cn(
              "relative flex w-full flex-col gap-px rounded-md py-1 pr-2 pl-6.5 text-left hover:bg-sidebar-accent hover:text-sidebar-foreground group-hover/row:bg-sidebar-accent",
              recentRow && "@container pl-2",
              props.dimmed ? "text-sidebar-foreground/55" : "text-sidebar-foreground/75",
              props.attention && "text-sidebar-foreground",
              props.active && "bg-sidebar-accent text-sidebar-foreground",
              drag?.dragging && "opacity-50",
            )}
            aria-current={props.active || undefined}
            data-thread-row={thread.id}
            draggable={drag !== undefined}
            onDragStart={drag?.onDragStart}
            onDragEnd={drag?.onDragEnd}
            onDragOver={drag?.onDragOver}
            onDrop={drag?.onDrop}
            onClick={() => props.actions.open(thread.id)}
            title={props.tooltip.filter(Boolean).join("\n")}
            style={indent}
          >
            {drag?.dropPlace && <DropLine place={drag.dropPlace} />}
            <span className={cn("flex h-5.5 w-full min-w-0 items-center gap-2.5", props.pinned !== undefined && "pr-6")}>
              {props.icon}
              <ThreadTitle thread={thread} titling={props.titling} className={cn("min-w-0 flex-1", props.attention && "font-medium")} />
              <BuildPosition id={thread.id} computer={props.computer} />
              {recentRow && counts && <span className="shrink-0 @[260px]:hidden">{counts}</span>}
            </span>
            <span className={cn("flex h-4.5 w-full min-w-0 items-center gap-2 pl-5.5", recentRow && "gap-1", action && !trailing && "pr-5")}>
              <img
                src={thread.provider === "claude" ? claudeLogo : openaiLogo}
                alt={provider}
                title={provider}
                draggable={false}
                className={cn("size-3.5 shrink-0", thread.provider === "codex" && "opacity-75 dark:invert")}
              />
              {recentRow && (
                <span
                  className={cn(
                    "max-w-2/5 truncate rounded bg-sidebar-accent px-1.5 text-[10.5px] leading-4 text-muted-foreground",
                    thread.links.length > 0 && "max-w-1/3",
                    thread.links.length > 0 && counts && "@[260px]:max-w-1/4",
                  )}
                  title={props.projectName}
                >
                  {props.projectName}
                </span>
              )}
              {recentRow && counts ? <span className="hidden shrink-0 @[260px]:block">{counts}</span> : counts}
              <RowLinks links={thread.links} repo={props.repo} machine={props.computer ?? null} />
              {trailing}
            </span>
            {/* Until it's opened, what a thread that stopped said, in a line: often all the user needs to see. */}
            {props.preview && <span className="line-clamp-2 w-full pl-5.5 text-[11px] leading-snug text-sidebar-foreground/70">{props.preview}</span>}
          </button>
        </ContextMenuTrigger>
        {/* The row takes the focus back unless something else has it: Rename replaces the row with a field that needs it. */}
        <ContextMenuContent
          className="w-60"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (document.activeElement === document.body) row.current?.focus({ preventScroll: true });
          }}
        >
          {props.pinned !== undefined && <ContextMenuItem onSelect={() => props.actions.togglePin(thread.id)}>
            <Pin />{props.pinned ? "Unpin thread" : "Pin thread"}
          </ContextMenuItem>}
          {readOnly ? <ContextMenuItem onSelect={() => props.actions.open(thread.id)}>Open thread</ContextMenuItem> : props.menu}
        </ContextMenuContent>
      </ContextMenu>
      {props.pinned !== undefined && <ThreadPin pinned={props.pinned} toggle={() => props.actions.togglePin(thread.id)}
        className={cn("absolute right-1 top-0", drag?.anyDragging && "pointer-events-none")} />}
      {action && (
        <div
          className={cn(
            "pointer-events-none absolute right-1 bottom-0.5 flex h-5.5 items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100",
            // Only while it shows, which it never does for a finger: a tap there opens the thread.
            !drag?.anyDragging && "group-hover/row:pointer-events-auto",
          )}
        >
          <IconButton label={action.label} onClick={action.onClick} className="size-6 [&_svg]:size-3.5!">
            {action.icon}
          </IconButton>
        </div>
      )}
    </div>
  );
}

/** The left padding of a sidebar row nested `depth` levels under the threads that started it; none at the top level. */
function nestedIndent(depth = 0): CSSProperties | undefined {
  return depth > 0 ? { paddingLeft: `${1.625 + depth * 0.875}rem` } : undefined;
}

/**
 * The fold button under a thread over the threads its agent started, with what they're up to:
 * "2 started · 1 working, 1 needs you".
 */
function StartedThreadsToggle({
  depth,
  count,
  summary,
  open,
  onToggle,
}: {
  depth: number;
  count: number;
  summary: { text: string; needsYou: number } | null;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <SidebarGroupToggle
      label={`${count} started`}
      open={open}
      onToggle={onToggle}
      depth={depth}
      title={`${countOf(count, "thread")} its agent started${summary ? `: ${summary.text}` : ""}. Click to ${open ? "hide" : "show"} them.`}
    >
      {summary && (
        <span className={cn("min-w-0 truncate", summary.needsYou > 0 ? "font-medium text-info" : "text-muted-foreground/60")}>· {summary.text}</span>
      )}
    </SidebarGroupToggle>
  );
}

/** The fold button over a project's Snoozed or Settled threads, or the threads a thread's agent started (see StartedThreadsToggle). */
function SidebarGroupToggle({
  label,
  count,
  open,
  onToggle,
  level = "thread",
  depth,
  title,
  children,
}: {
  label: string;
  /** Shown after the label, if given. */
  count?: number;
  open: boolean;
  onToggle: () => void;
  level?: "project" | "thread";
  /** How deep it's nested under the threads that started it. */
  depth?: number;
  title?: string;
  /** Anything to show after the label and count. */
  children?: ReactNode;
}) {
  return (
    <button
      className={cn(
        "flex h-6.5 w-full min-w-0 items-center gap-1.5 rounded-md text-left text-xs text-muted-foreground/80 hover:text-sidebar-foreground",
        level === "project" ? "pl-1.5" : "pl-6.5",
      )}
      style={nestedIndent(depth)}
      onClick={onToggle}
      aria-expanded={open}
      title={title}
    >
      <ChevronRight className={cn("shrink-0 transition-transform", level === "project" ? "size-3.5" : "size-3", open && "rotate-90")} />
      <span className="shrink-0">{label}</span>
      {count !== undefined && <span className="tabular-nums text-muted-foreground/60">{count}</span>}
      {children}
    </button>
  );
}

/** A sidebar row's Snooze submenu: the lengths from Settings (see snoozeChoices). */
function SnoozeSubmenu({ actions, thread, choices, label }: { actions: RowActions; thread: Thread; choices: readonly number[]; label: string }) {
  const editLengths = useContext(EditLengths);
  const threadId = thread.id;
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className="gap-2 data-[disabled]:pointer-events-none data-[disabled]:opacity-50">
        <AlarmClock /> {label}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-36">
        {choices.map((m) => (
          <ContextMenuItem key={m} onSelect={() => actions.mutate(threadId, { action: "snooze", minutes: m })}>
            {snoozeLabel(m)}
          </ContextMenuItem>
        ))}
        <ContextMenuItem onSelect={editLengths}>Edit lengths…</ContextMenuItem>
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

/** A sidebar row's toggle for settling the thread once the PRs it's implementing are merged or closed. */
function AutoSettleMenuItem({ actions, thread, fallback }: { actions: RowActions; thread: Thread; fallback: boolean }) {
  return (
    <ContextMenuCheckboxItem checked={threadAutoSettles(thread, fallback)} onCheckedChange={(v) => actions.mutate(thread.id, { action: "autoSettle", enabled: v === true })}>
      Settle when PRs are done
    </ContextMenuCheckboxItem>
  );
}

/** A sidebar row's toggle for hiding the thread from linked desktops. Only offered where the thread lives (its own computer, or a phone connected to it). */
function HideMenuItem({ thread }: { thread: Thread }) {
  const fallback = useContext(HideDefault);
  return (
    <ContextMenuCheckboxItem checked={threadHidden(thread, fallback)} onCheckedChange={(v) => void setHideFromComputers(thread.id, v === true)}>
      Hide from other computers
    </ContextMenuCheckboxItem>
  );
}

/** What the sidebar's thread rows do, as one object that keeps its identity so the rows can be memoized. */
interface RowActions {
  /** The rows are a linked Mac's. */
  linked: boolean;
  save?: (value: string) => void;
  mutate: (id: string, command: Exclude<SidebarAction, { action: "rename" }>) => void;
  open: (threadId: string) => void;
  rename: (threadId: string) => void;
  renameDone: () => void;
  togglePin: (id: string) => void;
  dragStart: (e: DragEvent<HTMLElement>, thread: Thread) => void;
  dragEnd: () => void;
  dragOver: (e: DragEvent<HTMLElement>, targetId: string, accepts: boolean) => void;
  drop: (e: DragEvent<HTMLElement>, targetId: string, accepts: boolean) => void;
}

/**
 * An active thread in the sidebar. Memoized, and given only plain values and the stable `actions`,
 * so an update to one thread re-renders its own row, not every row in the sidebar.
 */
const ActiveThreadRow = memo(function ActiveThreadRow({
  thread: t,
  projectName,
  recentFirst,
  repo,
  titling,
  active,
  renaming,
  trailing,
  attention,
  tasks,
  pinned,
  dragging,
  anyDragging,
  acceptsDrop,
  dropPlace,
  snoozeChoices: choices,
  autoSettle,
  openApps,
  actions,
  depth,
  readOnly,
  linkedTotals,
  computer,
}: LinkedRow & {
  thread: Thread;
  /** The project's GitHub repository, which links are shown relative to. */
  repo: string | null;
  projectName?: string;
  recentFirst: boolean;
  titling: boolean;
  active: boolean;
  renaming: boolean;
  trailing: string;
  /** The thread is waiting on the user. */
  attention: boolean;
  /** What the thread's session is running: sub-agents, background commands… */
  tasks: TaskCounts | undefined;
  pinned?: boolean;
  /** This row is the one being dragged. */
  dragging: boolean;
  anyDragging: boolean;
  /** What's being dragged can be dropped on this row. */
  acceptsDrop: boolean;
  dropPlace: DropPlace | null;
  /** The lengths its Snooze menu offers. */
  snoozeChoices: readonly number[];
  /** Whether threads settle on their own once their PRs are done, unless one says otherwise (Settings.autoSettleMerged). */
  autoSettle: boolean;
  /** The editor and terminal its menu opens the folder in. */
  openApps: OpenApps | null;
  actions: RowActions;
  /** How deep it's nested under the threads that started it. Nested rows can't be dragged: they go where their parent goes. */
  depth: number;
}) {
  const indicator = threadIndicator(t.status, attention, tasks);
  return (
    <SidebarThreadRow
      thread={t}
      repo={repo}
      projectName={projectName}
      titling={titling}
      active={active}
      renaming={renaming}
      actions={actions}
      readOnly={readOnly}
      linkedTotals={linkedTotals}
      computer={computer}
      pinned={pinned}
      icon={<ThreadStatusIcon indicator={indicator} />}
      trailing={trailing}
      attention={attention}
      preview={!recentFirst && attention && t.status === "idle" ? t.headline?.text : undefined}
      tooltip={[t.title, t.headline?.text ?? null, indicatorLabel(t, indicator, tasks, computer), t.status === "error" ? t.error : null, linksLine(t.links, repo)]}
      menu={
        <>
          <ContextMenuItem onSelect={() => actions.rename(t.id)}>
            <Pencil /> Rename
          </ContextMenuItem>
          {!t.assistant && (
            <ContextMenuItem disabled={titling} onSelect={() => actions.mutate(t.id, { action: "regenerate" })}>
              <Sparkles /> Regenerate name
            </ContextMenuItem>
          )}
          <SnoozeSubmenu actions={actions} thread={t} choices={choices} label="Snooze" />
          {/* The assistant never settles. */}
          {!t.assistant && (
            <>
              <ContextMenuItem disabled={isSettingUp(t.status)} onSelect={() => actions.mutate(t.id, { action: "settle" })}>
                <CircleCheck /> Settle
              </ContextMenuItem>
              <AutoSettleMenuItem actions={actions} thread={t} fallback={autoSettle} />
              {!actions.linked && <HideMenuItem thread={t} />}
            </>
          )}
          {!actions.linked && <QuestionSubmenu thread={t} />}
          {!actions.linked && <OpenInMenuItems threadId={t.id} apps={openApps} />}
        </>
      }
      // Not on a busy thread, where a stray click would cut its turn off; the menu and header still offer it.
      action={t.assistant || isWorking(t, tasks) || isBusy(t.status) ? undefined : { label: "Settle", icon: <CircleCheck />, onClick: () => actions.mutate(t.id, { action: "settle" }) }}
      depth={depth}
      // An assistant is dragged by the element around its row (see MacRows).
      drag={recentFirst || depth > 0 || t.assistant ? undefined : {
        dragging,
        anyDragging,
        dropPlace,
        onDragStart: (e) => actions.dragStart(e, t),
        onDragEnd: actions.dragEnd,
        onDragOver: (e) => actions.dragOver(e, t.id, acceptsDrop),
        onDrop: (e) => actions.drop(e, t.id, acceptsDrop),
      }}
    />
  );
});

/** A snoozed thread in the sidebar, memoized like ActiveThreadRow. */
const SnoozedThreadRow = memo(function SnoozedThreadRow({
  thread: t,
  projectName,
  repo,
  titling,
  active,
  renaming,
  wake,
  wakeLong,
  snoozeChoices: choices,
  autoSettle,
  openApps,
  actions,
  readOnly,
  linkedTotals,
  computer,
}: LinkedRow & {
  thread: Thread;
  repo: string | null;
  projectName?: string;
  titling: boolean;
  active: boolean;
  renaming: boolean;
  /** When it comes back, briefly and in full (see wakeText). */
  wake: string;
  wakeLong: string;
  snoozeChoices: readonly number[];
  autoSettle: boolean;
  openApps: OpenApps | null;
  actions: RowActions;
}) {
  return (
    <SidebarThreadRow
      thread={t}
      repo={repo}
      projectName={projectName}
      titling={titling}
      active={active}
      renaming={renaming}
      actions={actions}
      readOnly={readOnly}
      linkedTotals={linkedTotals}
      computer={computer}
      dimmed
      icon={<AlarmClock className="size-3 shrink-0 text-muted-foreground/60" />}
      trailing={wake}
      tooltip={[t.title, t.headline?.text ?? null, `${statusLabel(t, computer)} · ${wakeLong}`, linksLine(t.links, repo)]}
      menu={
        <>
          <ContextMenuItem onSelect={() => actions.mutate(t.id, { action: "unsnooze" })}>
            <AlarmClockOff /> Unsnooze
          </ContextMenuItem>
          <SnoozeSubmenu actions={actions} thread={t} choices={choices} label="Snooze again" />
          <ContextMenuItem onSelect={() => actions.rename(t.id)}>
            <Pencil /> Rename
          </ContextMenuItem>
          {!t.assistant && <>
            <ContextMenuItem disabled={isSettingUp(t.status)} onSelect={() => actions.mutate(t.id, { action: "settle" })}>
              <CircleCheck /> Settle
            </ContextMenuItem>
            <AutoSettleMenuItem actions={actions} thread={t} fallback={autoSettle} />
            {!actions.linked && <HideMenuItem thread={t} />}
          </>}
          {!actions.linked && <QuestionSubmenu thread={t} />}
          {!actions.linked && <OpenInMenuItems threadId={t.id} apps={openApps} />}
        </>
      }
      action={{ label: "Unsnooze", icon: <AlarmClockOff />, onClick: () => actions.mutate(t.id, { action: "unsnooze" }) }}
    />
  );
});

/** A settled thread in the sidebar, memoized like ActiveThreadRow. */
const SettledThreadRow = memo(function SettledThreadRow({
  thread: t,
  projectName,
  repo,
  titling,
  active,
  renaming,
  blocked,
  cleanup,
  cleanupLong,
  openApps,
  actions,
  readOnly,
  linkedTotals,
  computer,
}: LinkedRow & {
  thread: Thread;
  repo: string | null;
  projectName?: string;
  titling: boolean;
  active: boolean;
  renaming: boolean;
  /** Why cleanup kept the thread, if it did. */
  blocked: string | null;
  /** When it will be cleaned up, briefly and in full; null if it won't be. */
  cleanup: string | null;
  cleanupLong: string | null;
  openApps: OpenApps | null;
  actions: RowActions;
}) {
  return (
    <SidebarThreadRow
      thread={t}
      repo={repo}
      projectName={projectName}
      titling={titling}
      active={active}
      renaming={renaming}
      actions={actions}
      readOnly={readOnly}
      linkedTotals={linkedTotals}
      computer={computer}
      dimmed
      icon={blocked ? <TriangleAlert className="size-3 shrink-0 text-warning" /> : <CircleCheck className="size-3 shrink-0 text-muted-foreground/60" />}
      trailing={blocked ? null : cleanup}
      tooltip={[t.title, t.headline?.text ?? null, blocked ? `Not cleaned up: ${blocked}` : cleanupLong, linksLine(t.links, repo)]}
      menu={
        <>
          <ContextMenuItem onSelect={() => actions.mutate(t.id, { action: "unsettle" })}>
            <Undo2 /> Unsettle
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => actions.rename(t.id)}>
            <Pencil /> Rename
          </ContextMenuItem>
          {!actions.linked && !t.assistant && <HideMenuItem thread={t} />}
          {!actions.linked && <OpenInMenuItems threadId={t.id} apps={openApps} />}
        </>
      }
      action={{ label: "Unsettle", icon: <Undo2 />, onClick: () => actions.mutate(t.id, { action: "unsettle" }) }}
    />
  );
});

export const EditLengths = createContext(() => {});
/** The hideFromComputers setting, for HideMenuItem. */
export const HideDefault = createContext(false);

const localMutation: RowActions["mutate"] = (id, command) => {
  switch (command.action) {
    case "regenerate": return regenerateTitle(id);
    case "snooze": return snoozeThread(id, command.minutes);
    case "unsnooze": return unsnoozeThread(id);
    case "settle": return settleThread(id);
    case "unsettle": return unsettleThread(id);
    case "autoSettle": return setAutoSettle(id, command.enabled);
  }
};

// Keep the grant and revision the user saw, including across edits and confirmation dialogs.
function remoteMutation(host: DesktopState, id: string, command: SidebarAction) {
  const directory = host.directory;
  const revision = directory?.sidebar?.revisions?.[id];
  if (!directory?.control || !revision || !host.device || !host.trustId) return;
  void window.nimis.desktop({
    op: "thread", device: host.device, trustId: host.trustId, grant: directory.grant,
    request: { kind: "sidebar", command, id, revision, operation: operationId() },
  }).catch(showError);
}

export function MacRows({ mac, host, source, rows, tasks, openThreadId, live, focused, layout, recentFirst,
  settings, openApps, titling, renamingId, setRenamingId, setView, open, newThread }: {
  mac: string; host?: DesktopState; source: Project[]; rows: Thread[]; tasks: Record<string, TaskCounts>;
  openThreadId: string | null; live?: Pick<Thread, "id" | "status" | "attentionAt">; focused: boolean;
  layout: ReturnType<typeof useLayout>; recentFirst: boolean; settings: Settings | null; openApps: OpenApps | null;
  titling: ReadonlySet<string>; renamingId: string | null; setRenamingId: (id: string | null) => void;
  setView: (view: View) => void; open: (id: string) => void; newThread: (id: string) => void;
}) {
  const [editing, edit] = useState<{ host: DesktopState; id: string }>();
  const [settling, ask] = useState<{ host: DesktopState; thread: Thread; children: Thread[] } | null>(null);
  const owner = host?.directory?.sidebar;
  const cleanupSettings = host ? owner ? { cleanUpAfterHours: owner.settings.cleanUpSettled ? owner.settings.cleanUpSettledAfterHours : null } : null : settings;
  const autoSettle = host ? owner?.settings.autoSettleMerged ?? false : autoSettleDefault(settings);
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const isSeen = (t: Thread) => focused && openThreadId === t.id;
  // An older conversation response must never expose quick Settle on a busy directory row.
  const current = live && live.id === openThreadId
    ? rows.map(t => t.id === live.id && !isBusy(t.status) && !isSettingUp(t.status) ? { ...t, ...live } : t)
    : rows;
  const { projects, threads, main, more } = organize(layout, mac, source, current, recentFirst);
  const labels = projectLabels(projects);
  const projectById = new Map(projects.map(p => [p.id, p]));
  // Navigating directly to a child reveals its ancestors without changing saved folds during search.
  const [hidden, hide] = useState<string[]>([]);
  useEffect(() => hide([]), [openThreadId]);
  const ancestors = openThreadId && !recentFirst ? ancestorIds(openThreadId, threads) : [];
  const assistants = threads.filter(t => t.assistant);
  const canCreate = !host || host.directory?.control;
  const expanded = !!layout.flags[mac + "/more"];
  const startDrag = (e: DragEvent<HTMLElement>, item: Dragging) => {
    e.dataTransfer.effectAllowed = "move";
    // A private type, so dropping onto a text field doesn't paste anything.
    e.dataTransfer.setData("application/x-nimis-sidebar", item.id);
    setDragging(item);
  };

  const endDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

  /** The ids `item` is reordered among: every project, every assistant's home, or its project's active (unsettled, unsnoozed) threads. */
  const siblingIds = (item: Dragging) =>
    item.kind === "project"
      ? projects.map((p) => p.id)
      : item.kind === "assistant" ? assistants.map(t => t.projectId)
      : threads.filter(t => t.projectId === item.projectId && !t.snoozedUntil && !t.settledAt && !t.assistant).map(t => t.id);

  /** Accepts the drag over `targetId` if `accepts`, marking where it would land when that moves anything. */
  const dragOver = (e: DragEvent<HTMLElement>, targetId: string, accepts: boolean) => {
    if (!dragging || !accepts) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    const place = dropPlace(e);
    const ids = siblingIds(dragging);
    const next = moveId(ids, dragging.id, targetId, place) !== ids ? { id: targetId, place } : null;
    if (next?.id !== dropTarget?.id || next?.place !== dropTarget?.place) setDropTarget(next);
  };

  const drop = (e: DragEvent<HTMLElement>, targetId: string, accepts: boolean) => {
    if (!dragging || !accepts) return;
    e.preventDefault();
    e.stopPropagation();
    const ids = siblingIds(dragging);
    const next = moveId(ids, dragging.id, targetId, dropPlace(e));
    if (next !== ids) {
      layout.order(dragging.kind === "project" ? mac : dragging.kind === "assistant" ? ASSISTANT_ORDER : mac + "/threads/" + dragging.projectId, next);
    }
    endDrag();
  };

  const mutateLinked: RowActions["mutate"] = (id, command) => {
    if (!host) return;
    if (command.action === "settle") {
      const thread = rows.find(t => t.id === id);
      if (!thread) return;
      const children = unsettledDescendants(thread, rows);
      if (children.length) return ask({ host, thread, children });
    }
    remoteMutation(host, id, command);
  };

  // The rows' actions keep one identity for as long as the section shows, so the memoized rows skip
  // re-rendering; the handlers they call are this render's, read through a ref.
  const isPinned = (id: string) => !!layout.flags[threadPinKey(mac, id)];
  const togglePin = (id: string) => layout.flag(threadPinKey(mac, id), !isPinned(id));
  const handlers = useRef({ togglePin, startDrag, endDrag, dragOver, drop, open, host, editing, mutateLinked });
  handlers.current = { togglePin, startDrag, endDrag, dragOver, drop, open, host, editing, mutateLinked };
  const linked = !!host;
  const rowActions = useMemo(
    (): RowActions => ({
      linked,
      open: (id) => handlers.current.open(id),
      togglePin: id => handlers.current.togglePin(id),
      dragStart: (e, t) => handlers.current.startDrag(e, { kind: "thread", id: t.id, projectId: t.projectId }),
      dragEnd: () => handlers.current.endDrag(),
      dragOver: (e, targetId, accepts) => handlers.current.dragOver(e, targetId, accepts),
      drop: (e, targetId, accepts) => handlers.current.drop(e, targetId, accepts),
      ...(linked ? {
        rename: (id) => handlers.current.host && edit({ host: handlers.current.host, id }),
        renameDone: () => edit(undefined),
        save: (title) => {
          const { editing } = handlers.current;
          if (editing) remoteMutation(editing.host, editing.id, { action: "rename", title });
        },
        mutate: (id, command) => handlers.current.mutateLinked(id, command),
      } : {
        rename: setRenamingId,
        renameDone: () => setRenamingId(null),
        mutate: localMutation,
      }),
    }),
    [linked, setRenamingId],
  );
  const linkedRow = (id: string): LinkedRow | undefined => host && {
    readOnly: !host.directory?.control || !owner?.revisions?.[id],
    linkedTotals: owner?.totals[id],
    computer: machineName(host),
  };
  const editingId = host ? editing?.id : renamingId;
  const naming = (id: string) => host ? !!owner?.titling.includes(id) : titling.has(id);
  const renderGroup = ({ project: p, active, activeThreads, snoozed: snoozedThreads, settled: settledThreads }: typeof main[number]) => {
    const groupId = p?.id ?? "recent";
    const key = mac + "/" + groupId;
    const pinned = layout.flags[mac + "/pin/" + groupId];
    const showSnoozed = !!layout.flags[key + "/snoozed"];
    const showSettled = !!layout.flags[key + "/settled"];
    const open = !p?.collapsed;
    const waiting = open ? 0 : activeThreads.filter((t) => waitingOnUser(t, isSeen, tasks[t.id])).length;

    const inMore = (id: string) => more.some(g => g.project?.id === id);
    const acceptsProject = !!p && dragging?.kind === "project" && inMore(p.id) === inMore(dragging.id);
    const rowProject = (t: Thread) => {
      const project = projectById.get(t.projectId)!;
      return { repo: project.githubRepo, projectName: p ? undefined : labels.get(project.id), ...linkedRow(t.id) };
    };
    /** Active threads' rows, with the threads each one's agent started under it (see threadTree.ts). */
    const activeRows = (nodes: ThreadNode[], depth: number): ReactNode =>
      nodes.map(({ thread: t, children }) => {
        const acceptsDrop = !!p && depth === 0 && dragging?.kind === "thread" && dragging.projectId === t.projectId
          && isPinned(dragging.id) === isPinned(t.id);
        const started = descendants({ thread: t, children });
        const showStarted = started.length > 0 && (layout.flags[mac + "/started/" + t.id] || (ancestors.includes(t.id) && !hidden.includes(t.id)));
        return (
          <Fragment key={t.id}>
            <ActiveThreadRow
              recentFirst={recentFirst}
              thread={t}
              {...rowProject(t)}
              titling={naming(t.id)}
              active={openThreadId === t.id}
              renaming={editingId === t.id}
              trailing={timeAgo(recentFirst ? recentActivity(t) : t.updatedAt)}
              attention={waitingOnUser(t, isSeen, tasks[t.id])}
              tasks={tasks[t.id]}
              pinned={isPinned(t.id)}
              dragging={dragging?.id === t.id}
              anyDragging={dragging !== null}
              acceptsDrop={acceptsDrop}
              dropPlace={acceptsDrop && dropTarget?.id === t.id ? dropTarget.place : null}
              snoozeChoices={snoozeChoices(settings)}
              autoSettle={autoSettle}
              openApps={openApps}
              actions={rowActions}
              depth={depth}
            />
            {started.length > 0 && (
              <StartedThreadsToggle
                depth={depth + 1}
                count={started.length}
                summary={rollUp(started, (c) => waitingOnUser(c, isSeen, tasks[c.id]), tasks)}
                open={showStarted}
                onToggle={() => {
                    if (ancestors.includes(t.id)) hide(showStarted ? [...hidden, t.id] : hidden.filter(id => id !== t.id));
                    layout.flag(mac + "/started/" + t.id, !showStarted);
                  }}
              />
            )}
            {showStarted && activeRows(children, depth + 1)}
          </Fragment>
        );
      });
    return (
      <div
        key={groupId}
        className={cn("relative mt-0.5", dragging?.kind === "project" && dragging.id === groupId && "opacity-50")}
        onDragOver={(e) => dragOver(e, groupId, acceptsProject)}
        onDrop={(e) => drop(e, groupId, acceptsProject)}
      >
        {p && <>
        {acceptsProject && dropTarget?.id === p.id && <DropLine place={dropTarget.place} />}
        <div className="group flex items-center rounded-md hover:bg-sidebar-accent" draggable onDragStart={(e) => startDrag(e, { kind: "project", id: p.id })} onDragEnd={endDrag}>
          <button className="flex h-7.5 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-left font-medium text-sidebar-foreground/80" onClick={() => layout.flag(mac + "/fold/" + p.id, open)} title={p.path}>
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground/60 transition-transform", open && "rotate-90")} />
            <span className="truncate">{labels.get(p.id)}</span>
            {waiting > 0 && (
              <Badge className={cn("ml-auto rounded-full px-1.5 py-px text-[10px] tabular-nums", TONE.info.badge)} title={`${waiting} waiting on you`}>
                {waiting}
              </Badge>
            )}
          </button>
          <div className="flex pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-md:opacity-100 pointer-coarse:opacity-100">
            {!host && p.githubRepo && <IconButton label="Project tasks" onClick={() => setView({ kind: "project-tasks", projectId: p.id })} className="size-6">
              <ListChecks />
            </IconButton>}
            {!host && p.id !== NO_PROJECT && <IconButton label="Project settings" onClick={() => setView({ kind: "project-settings", projectId: p.id })} className="size-6">
              <SlidersHorizontal />
            </IconButton>}
            <IconButton label={pinned ? "Unpin project" : "Pin project"} className={cn("size-6", pinned && "text-info")} onClick={() => layout.flag(mac + "/pin/" + p.id, !pinned)}><Pin /></IconButton>
            {canCreate && <IconButton label="New thread" onClick={() => newThread(p.id)} className="size-6">
              <Plus />
            </IconButton>}
          </div>
        </div>
        </>}
        {open && !active.length && !snoozedThreads.length && !settledThreads.length && <div className="py-1 pl-7 text-xs text-muted-foreground/70">No threads yet</div>}
        {open && activeRows(active, 0)}
        {open && snoozedThreads.length > 0 && (
          <>
            <SidebarGroupToggle label="Snoozed" count={snoozedThreads.length} open={showSnoozed} onToggle={() => layout.flag(key + "/snoozed", !showSnoozed)} />
            {showSnoozed &&
              snoozedThreads.map((t) => (
                <SnoozedThreadRow
                  key={t.id}
                  thread={t}
                  {...rowProject(t)}
                  titling={naming(t.id)}
                  active={openThreadId === t.id}
                  renaming={editingId === t.id}
                  wake={wakeText(t)}
                  wakeLong={wakeText(t, true)}
                  snoozeChoices={snoozeChoices(settings)}
                  autoSettle={autoSettle}
                  openApps={openApps}
                  actions={rowActions}
                />
              ))}
          </>
        )}
        {open && settledThreads.length > 0 && (
          <>
            <SidebarGroupToggle label="Settled" count={settledThreads.length} open={showSettled} onToggle={() => layout.flag(key + "/settled", !showSettled)} />
            {showSettled &&
              settledThreads.map((t) => (
                <SettledThreadRow
                  key={t.id}
                  thread={t}
                  {...rowProject(t)}
                  titling={naming(t.id)}
                  active={openThreadId === t.id}
                  renaming={editingId === t.id}
                  blocked={cleanupBlocked(t, cleanupSettings)}
                  cleanup={cleanupText(t, cleanupSettings)}
                  cleanupLong={cleanupText(t, cleanupSettings, true)}
                  openApps={openApps}
                  actions={rowActions}
                />
              ))}
          </>
        )}
      </div>
    );
  };
  return <div onDragOver={() => dropTarget && setDropTarget(null)}
    onDragLeave={e => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropTarget(null)}>
    {/* A linked Mac's assistants can't be arranged from here. While one is renamed, dragging the field's text isn't a move. */}
    {assistants.map(assistant => <div key={assistant.id}
      className={cn("relative pt-1", dragging?.kind === "assistant" && dragging.id === assistant.projectId && "opacity-50")}
      draggable={!host && editingId !== assistant.id}
      onDragStart={e => !host && editingId !== assistant.id && startDrag(e, { kind: "assistant", id: assistant.projectId })} onDragEnd={endDrag}
      onDragOver={e => dragOver(e, assistant.projectId, dragging?.kind === "assistant")}
      onDrop={e => drop(e, assistant.projectId, dragging?.kind === "assistant")}>
      {dragging?.kind === "assistant" && dropTarget?.id === assistant.projectId && <DropLine place={dropTarget.place} />}
      {assistant.snoozedUntil !== null ? (
        <SnoozedThreadRow {...linkedRow(assistant.id)} thread={assistant} repo={null} titling={false} active={openThreadId === assistant.id}
          renaming={editingId === assistant.id} wake={wakeText(assistant)} wakeLong={wakeText(assistant, true)}
          snoozeChoices={snoozeChoices(settings)} autoSettle={false} openApps={openApps} actions={rowActions} />
      ) : (
        <ActiveThreadRow {...linkedRow(assistant.id)} recentFirst={recentFirst} thread={assistant} repo={null} titling={false}
          active={openThreadId === assistant.id} renaming={editingId === assistant.id} trailing={timeAgo(assistant.updatedAt)}
          attention={waitingOnUser(assistant, isSeen, tasks[assistant.id])} tasks={tasks[assistant.id]}
          dragging={false} anyDragging={dragging !== null} acceptsDrop={false} dropPlace={null}
          snoozeChoices={snoozeChoices(settings)} autoSettle={false} openApps={openApps} actions={rowActions} depth={0} />
      )}
    </div>)}

    {host && !canCreate && <div className="pl-5 text-xs text-muted-foreground">View only</div>}
    {recentFirst && canCreate && !!projects.length && <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="xs"><Plus /> New thread</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[80vw]">
        <DropdownMenuLabel>New thread in</DropdownMenuLabel>
        {projects.map(p => <DropdownMenuItem key={p.id} onSelect={() => newThread(p.id)}>
          <span className="truncate" title={p.path}>{labels.get(p.id)}</span>
        </DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
    {settling && <SettleChildrenDialog tasks={settling.host.directory?.tasks} request={settling} onCancel={() => ask(null)} onSettle={withChildren => {
      ask(null);
      for (const t of [settling.thread, ...(withChildren ? settling.children : [])]) remoteMutation(settling.host, t.id, { action: "settle" });
    }} />}
    {main.map(renderGroup)}
    {!!more.length && <SidebarGroupToggle level="project" label="More projects" count={more.length} open={expanded}
      onToggle={() => layout.flag(mac + "/more", !expanded)} />}
    {expanded && more.map(renderGroup)}
  </div>;
}

/**
 * The run renaming every open thread, kept outside the component so leaving the thread list and coming back
 * still shows it going. Its result is reported once, by whoever started it.
 */
let renamingOpenThreads: Promise<unknown> | null = null;

const plural = (n: number) => `${n} ${n === 1 ? "thread" : "threads"}`;

function renameOpenThreads(): Promise<unknown> {
  renamingOpenThreads ??= window.nimis
    .regenerateOpenTitles()
    .then(({ renamed, failed, error }) => {
      if (failed > 0) toast.error(`Couldn't rename ${plural(failed)}${renamed > 0 ? ` (renamed ${renamed})` : ""}: ${error}`);
      else if (renamed > 0) toast.success(`Renamed ${plural(renamed)}.`);
      else toast.info("No thread needed a new name. Names you set yourself are kept.");
    }, showError)
    .finally(() => (renamingOpenThreads = null));
  return renamingOpenThreads;
}

/** Regenerates every open thread's name, and says how it went once they're all done. */
export function RenameOpenThreadsButton() {
  const [running, setRunning] = useState(renamingOpenThreads !== null);
  const follow = (run: Promise<unknown>) => {
    setRunning(true);
    void run.finally(() => setRunning(false));
  };
  useEffect(() => {
    if (renamingOpenThreads) follow(renamingOpenThreads);
  }, []);
  return (
    <Button variant="ghost" size="xs" className="mx-2 self-start text-muted-foreground" title="Regenerate names for all open threads. Names you set are kept." onClick={() => follow(renameOpenThreads())} disabled={running}>
      <Sparkles /> {running ? "Renaming…" : "Rename open threads"}
    </Button>
  );
}
