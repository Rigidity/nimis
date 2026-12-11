// The ⌘K command palette: jump to a thread, start one, act on the open thread, or go to Settings.

import {
  AlarmClock,
  AlarmClockOff,
  BellDot,
  Brain,
  Check,
  CircleCheck,
  Cpu,
  FolderOpen,
  GitBranch,
  Globe,
  HardDrive,
  Pencil,
  Settings as SettingsIcon,
  Shield,
  Sparkles,
  Square,
  Undo2,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import {
  DEFAULT_SNOOZE_MINUTES,
  EFFORT_LEVELS,
  effortLabel,
  isBusy,
  isSettingUp,
  modelLabel,
  modelOptions,
  PERMISSION_MODES,
  type Project,
  type Settings,
  snoozeLabel,
  type Thread,
  type Workspace,
} from "@shared/types";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { waitingOnUser } from "./activity";
import { showError } from "./errors";
import { rankBy, rankThreads, type ThreadTier } from "./paletteSearch";
import { type Shortcut, shortcutLabel } from "./shortcuts";
import { ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";

/** What the open thread's view lets the palette do to it; ThreadView fills it in. */
export interface ThreadCommands {
  threadId: string;
  rename: () => void;
  browserOpen: boolean;
  setBrowserOpen: (open: boolean) => void;
}

/** A sub-list the palette can open in place of the main one. */
type Page = "snooze" | "mode" | "effort" | "model";

const PAGE_TITLES: Record<Page, string> = {
  snooze: "Snooze for…",
  mode: "Permission mode",
  effort: "Reasoning effort",
  model: "Model",
};

interface Item {
  id: string;
  label: string;
  /** Other words it's found by. Its hint isn't searched, so a thread's title there doesn't put the command above the thread. */
  keywords?: string[];
  icon: ReactNode;
  /** Shown faintly after the label, like the current setting. */
  hint?: string;
  shortcut?: Shortcut;
  disabled?: boolean;
  /** The current choice on a page. */
  checked?: boolean;
  /** Opens a page instead of running anything. */
  page?: Page;
  run?: () => void;
  /**
   * The command puts the focus somewhere itself (a title being renamed, a new thread's prompt, the
   * composer of the thread it opens), so closing the palette doesn't hand it back to where it was.
   */
  focuses?: boolean;
}

interface Group {
  heading: string;
  items: Item[];
  /** Already filtered and ranked by what's typed (the thread groups, by rankThreads). */
  ranked?: boolean;
}

const TIER_HEADINGS: Record<ThreadTier, string> = { open: "Threads", snoozed: "Snoozed", settled: "Settled" };

export function CommandPalette(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  threads: Thread[];
  /** The thread on screen, if one is. */
  currentThread: Thread | undefined;
  /** What the thread on screen's view can do; null when none is open. */
  threadCommands: RefObject<ThreadCommands | null>;
  titling: ReadonlySet<string>;
  subagents: Readonly<Record<string, number>>;
  /** Threads waiting on the user, the one that has waited longest first. */
  attention: Thread[];
  isSeen: (t: Thread) => boolean;
  settings: Settings | null;
  /** The project ⌘N starts a thread in. */
  defaultProjectId: string | null;
  openThread: (threadId: string) => void;
  newThread: (projectId: string, workspace: Workspace) => void;
  openSettings: () => void;
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<Page | null>(null);
  /** The highlighted item's id. */
  const [selected, setSelected] = useState("");
  /** The command picked put the focus somewhere itself (see Item.focuses). */
  const movedFocus = useRef(false);

  // Each time it opens, it starts from the main list with nothing typed.
  useEffect(() => {
    if (props.open) movedFocus.current = false;
    else {
      setSearch("");
      setPage(null);
    }
  }, [props.open]);

  const choose = (item: Item) => {
    if (item.disabled) return;
    if (item.page) {
      setPage(item.page);
      setSearch("");
      return;
    }
    movedFocus.current = item.focuses === true;
    props.onOpenChange(false);
    // A command that puts the focus somewhere waits until the palette has gone: until then its focus
    // trap would pull the focus back from a field the command opens, like a title to rename.
    if (item.focuses) setTimeout(() => item.run?.(), 0);
    else item.run?.();
  };

  const thread = props.currentThread;
  // The view's commands, only once it's the view of the thread on screen.
  const view = props.threadCommands.current?.threadId === thread?.id ? props.threadCommands.current : null;
  const projectName = (id: string) => props.projects.find((p) => p.id === id)?.name ?? "";

  const groups: Group[] = page && thread ? pageGroups(page, thread, props.settings) : rootGroups();

  function rootGroups(): Group[] {
    const out: Group[] = [];
    if (thread) out.push({ heading: "This thread", items: threadItems(thread, props.titling.has(thread.id), view) });

    const goTo: Item[] = [];
    const next = props.attention.find((t) => t.id !== thread?.id);
    if (next) {
      goTo.push({
        id: "need-you",
        label: "Go to the thread that needs you",
        keywords: ["attention", "waiting", "next"],
        icon: <BellDot />,
        hint: next.title,
        focuses: true,
        run: () => props.openThread(next.id),
      });
    }
    goTo.push({ id: "settings", label: "Settings", keywords: ["preferences", "options"], icon: <SettingsIcon />, shortcut: "settings", focuses: true, run: props.openSettings });
    out.push({ heading: "Go to", items: goTo });

    out.push({
      heading: "New thread",
      items: props.projects.flatMap((p): Item[] => [
        {
          id: `new:${p.id}`,
          label: `New thread in ${p.name}`,
          keywords: ["worktree", "start", "create"],
          icon: <GitBranch />,
          hint: "Worktree",
          shortcut: p.id === props.defaultProjectId ? "new-thread" : undefined,
          focuses: true,
          run: () => props.newThread(p.id, "worktree"),
        },
        {
          id: `new-local:${p.id}`,
          label: `New thread in ${p.name}`,
          keywords: ["local", "project folder", "no worktree", "start", "create"],
          icon: <HardDrive />,
          hint: "Project folder",
          focuses: true,
          run: () => props.newThread(p.id, "local"),
        },
      ]),
    });

    const ranked = rankThreads(props.threads, search, projectName);
    for (const tier of ["open", "snoozed", "settled"] as const) {
      out.push({ heading: TIER_HEADINGS[tier], items: ranked[tier].map((t) => threadItem(t, tier)), ranked: true });
    }
    return out;
  }

  function threadItem(t: Thread, tier: ThreadTier): Item {
    const icon =
      tier === "open" ? (
        <ThreadStatusIcon indicator={threadIndicator(t.status, waitingOnUser(t, props.isSeen, props.subagents[t.id]), props.subagents[t.id] ?? 0)} />
      ) : tier === "snoozed" ? (
        <AlarmClock />
      ) : (
        <CircleCheck />
      );
    return { id: `thread:${t.id}`, label: t.title, icon, hint: projectName(t.projectId), focuses: true, run: () => props.openThread(t.id) };
  }

  function threadItems(t: Thread, titling: boolean, view: ThreadCommands | null): Item[] {
    const items: Item[] = [];
    if (view) items.push({ id: "rename", label: "Rename thread", icon: <Pencil />, focuses: true, run: view.rename });
    items.push({ id: "regenerate", label: "Regenerate name", icon: <Sparkles />, disabled: titling, run: () => void window.nimis.regenerateTitle(t.id).catch(showError) });
    if (isBusy(t.status)) {
      items.push({ id: "stop", label: "Stop", keywords: ["interrupt", "cancel"], icon: <Square />, run: () => void window.nimis.interruptThread(t.id).catch(showError) });
    }
    if (t.settledAt === null) {
      if (t.snoozedUntil === null) {
        // One waiting for an approval can't go on without you, so it can't be snoozed.
        items.push({ id: "snooze", label: "Snooze thread…", icon: <AlarmClock />, disabled: t.status === "awaiting-approval", page: "snooze" });
      } else {
        items.push({ id: "unsnooze", label: "Unsnooze thread", icon: <AlarmClockOff />, run: () => void window.nimis.unsnoozeThread(t.id).catch(showError) });
      }
      items.push({
        id: "settle",
        label: "Settle thread",
        keywords: ["done", "finish"],
        icon: <CircleCheck />,
        disabled: isSettingUp(t.status),
        run: () => void window.nimis.settleThread(t.id).catch(showError),
      });
    } else {
      items.push({ id: "unsettle", label: "Unsettle thread", icon: <Undo2 />, run: () => void window.nimis.unsettleThread(t.id).catch(showError) });
    }
    items.push(
      { id: "mode", label: "Change permission mode…", icon: <Shield />, hint: PERMISSION_MODES.find((m) => m.value === t.permissionMode)?.label, page: "mode" },
      { id: "effort", label: "Change reasoning effort…", icon: <Brain />, hint: effortLabel(t.effort), page: "effort" },
      { id: "model", label: "Change model…", icon: <Cpu />, hint: t.model ? modelLabel(t.model) : undefined, page: "model" },
    );
    if (view) {
      items.push({
        id: "browser",
        label: view.browserOpen ? "Hide browser" : "Show browser",
        keywords: ["browser panel", "toggle"],
        icon: <Globe />,
        run: () => view.setBrowserOpen(!view.browserOpen),
      });
    }
    items.push({ id: "open-folder", label: "Open thread's folder", keywords: ["finder", "worktree", "reveal"], icon: <FolderOpen />, run: () => void window.nimis.openPath(t.cwd) });
    return items;
  }

  const shown = groups
    .map((g) => (g.ranked ? g : { ...g, items: rankBy(g.items, search, (i) => [i.label, ...(i.keywords ?? [])]) }))
    .filter((g) => g.items.length > 0);

  // What's typed or the list changing highlights the first item again.
  const first = shown[0]?.items[0]?.id ?? "";
  useEffect(() => setSelected(first), [first, page, search, props.open]);

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        // No closing animation, so the palette is gone right away and a command that moves the focus runs at once.
        className="top-[18%] translate-y-0 overflow-hidden p-0 data-[state=closed]:animate-none! sm:max-w-xl"
        showCloseButton={false}
        onEscapeKeyDown={(e) => {
          // Escape on a page goes back to the main list.
          if (page) {
            e.preventDefault();
            setPage(null);
            setSearch("");
          }
        }}
        onCloseAutoFocus={(e) => {
          if (movedFocus.current) e.preventDefault();
          movedFocus.current = false;
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">Jump to a thread, start one, or run a command.</DialogDescription>
        {/* Filtered here (see paletteSearch.ts), so open threads stay above snoozed and settled ones. */}
        <Command shouldFilter={false} loop value={selected} onValueChange={setSelected} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground">
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={page ? PAGE_TITLES[page] : "Search threads and commands…"}
            onKeyDown={(e) => {
              if (e.key === "Backspace" && !search && page) {
                e.preventDefault();
                setPage(null);
              }
            }}
          />
          <CommandList className="max-h-[min(420px,60vh)]">
            <CommandEmpty>Nothing matches.</CommandEmpty>
            {shown.map((g) => (
              <CommandGroup key={g.heading} heading={g.heading}>
                {g.items.map((item) => (
                  <CommandItem key={item.id} value={item.id} disabled={item.disabled} onSelect={() => choose(item)}>
                    {item.icon}
                    <span className="truncate">{item.label}</span>
                    <span className="ml-auto flex min-w-0 items-center gap-2 pl-2">
                      {item.hint && <span className="truncate text-xs text-muted-foreground">{item.hint}</span>}
                      {item.checked && <Check />}
                      {item.shortcut && <CommandShortcut className="ml-0">{shortcutLabel(item.shortcut)}</CommandShortcut>}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

/** The choices on one of the palette's pages, for the thread on screen. */
function pageGroups(page: Page, t: Thread, settings: Settings | null): Group[] {
  const icon = <span className="size-4" />;
  switch (page) {
    case "snooze":
      return [
        {
          heading: PAGE_TITLES.snooze,
          items: (settings?.snoozeMinutes ?? DEFAULT_SNOOZE_MINUTES).map((m) => ({
            id: `snooze:${m}`,
            label: snoozeLabel(m),
            icon: <AlarmClock />,
            run: () => void window.nimis.snoozeThread(t.id, m).catch(showError),
          })),
        },
      ];
    case "mode":
      return [
        {
          heading: PAGE_TITLES.mode,
          items: PERMISSION_MODES.map((m) => ({
            id: `mode:${m.value}`,
            label: m.label,
            icon,
            checked: m.value === t.permissionMode,
            run: () => void window.nimis.setPermissionMode(t.id, m.value).catch(showError),
          })),
        },
      ];
    case "effort":
      return [
        {
          heading: PAGE_TITLES.effort,
          items: EFFORT_LEVELS.map((e) => ({
            id: `effort:${e.value}`,
            label: e.label,
            icon,
            checked: e.value === t.effort,
            run: () => void window.nimis.setEffort(t.id, e.value).catch(showError),
          })),
        },
      ];
    case "model":
      return [
        {
          heading: PAGE_TITLES.model,
          items: modelOptions(t.model).map((m) => ({
            id: `model:${m.value}`,
            label: m.label,
            icon,
            checked: m.value === t.model,
            run: () => void window.nimis.setModel(t.id, m.value).catch(showError),
          })),
        },
      ];
  }
}
