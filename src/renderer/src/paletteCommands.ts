import { NO_PROJECT, queueHeld } from "@shared/types";
// What the ⌘K command palette lists: the open thread's commands, places to go, new threads and every
// thread, filtered by what's typed. Kept free of React so it can be tested; CommandPalette.tsx draws it.

import {
  Activity,
  AlarmClock,
  AlarmClockOff,
  ArrowRightLeft,
  BellDot,
  ChartColumn,
  Brain,
  CircleCheck,
  Cpu,
  FileText,
  FoldVertical,
  FolderOpen,
  GitMerge,
  SquareCode,
  SquareTerminal,
  GitBranch,
  Globe,
  HardDrive,
  LayoutDashboard,
  OctagonPause,
  type LucideIcon,
  Monitor,
  MonitorOff,
  PanelLeft,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Settings as SettingsIcon,
  Shield,
  Sparkles,
  Square,
  Undo2,
} from "lucide-react";
import {
  EFFORT_LEVELS,
  effortLabel,
  isBusy,
  isSettingUp,
  modelLabel,
  modelOptions,
  permissionModes,
  permissionModeLabel,
  type Project,
  type Settings,
  snoozeLabel,
  type Thread,
  type ThreadQueue,
  type Workspace,
} from "@shared/types";
import { capabilities, type ProviderId, providerLabel } from "@shared/providers";
import type { OpenTarget } from "@shared/openIn";
import type { PromptTemplate } from "@shared/templates";
import { offered } from "./pairedApi";
import { rankBy, rankThreads, type ThreadTier } from "./paletteSearch";
import { type PanelAction, panelActionLabel } from "./panelLayout";
import { perfMonitorEnabled, togglePerfMonitor } from "./perfMonitor";
import { findSettings, saysWords, type SettingsSection, type ShowSetting } from "./settingsIndex";
import type { Shortcut } from "./shortcuts";
import {
  autoSettleDefault,
  compactThread,
  interruptThread,
  openInLabel,
  openThreadIn,
  regenerateTitle,
  setAutoSettle,
  setEffort,
  setHideFromComputers,
  setModel,
  setPermissionMode,
  settleThread,
  snoozeChoices,
  snoozeThread,
  startNewSession,
  switchChoice,
  threadAutoSettles,
  threadHidden,
  toggleQueue,
  unsettleThread,
  unsnoozeThread,
} from "./threadActions";

/** What the open thread's view lets the palette do to it; ThreadView fills it in. */
export interface ThreadCommands {
  threadId: string;
  turnBoundary?: number;
  /** The thread's queue, once it has loaded. */
  queue: ThreadQueue | null;
  rename: () => void;
  /** Asks to continue the thread on another provider. */
  switchProvider: (to: ProviderId) => void;
  /** What toggling the browser does (see togglePanel). */
  browserAction: PanelAction;
  toggleBrowser: () => void;
}

/** A sub-list for the thread on screen. */
type ThreadPage = "snooze" | "mode" | "effort" | "model";

/** A sub-list the palette can open in place of the main one: one for the thread on screen, or the projects to start a global template in. */
export type Page = ThreadPage | TemplatePage;

const PAGE_TITLES: Record<ThreadPage, string> = {
  snooze: "Snooze for…",
  mode: "Permission mode",
  effort: "Reasoning effort",
  model: "Model",
};

type TemplatePage = `template:${string}`;
const isTemplatePage = (page: Page): page is TemplatePage => page.startsWith("template:");
const templateOfPage = (page: TemplatePage) => page.slice("template:".length);

/** What the search field says on a page. */
export function pageTitle(page: Page, templates: readonly PromptTemplate[]): string {
  if (!isTemplatePage(page)) return PAGE_TITLES[page];
  const id = templateOfPage(page);
  return `Start “${templates.find((t) => t.id === id)?.name ?? "template"}” in…`;
}

export interface PaletteItem {
  id: string;
  label: string;
  /** Other words it's found by. Its hint isn't searched, so a thread's title there doesn't put the command above the thread. */
  keywords?: string[];
  /** A command's icon; a thread's row shows the thread's status instead. */
  icon?: LucideIcon;
  /** The thread a row opens, in the palette's thread groups. */
  thread?: { thread: Thread; tier: ThreadTier };
  /** Shown faintly after the label, like the current setting or a thread's project. */
  hint?: string;
  /** The row's tooltip, for a choice whose label doesn't say what it does. */
  description?: string;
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

export interface PaletteGroup {
  heading: string;
  items: PaletteItem[];
}

export interface PaletteInput {
  codexModels?: import("@shared/providers").ModelChoice[];
  page: Page | null;
  search: string;
  projects: Project[];
  threads: Thread[];
  /** The thread on screen, if one is. */
  currentThread: Thread | undefined;
  /** What the thread on screen's view can do, when it's that thread's. */
  view: ThreadCommands | null;
  titling: ReadonlySet<string>;
  /** Threads whose session is compacting its conversation right now. */
  compacting: ReadonlySet<string>;
  /** Threads stopped until the user acts, the one that has waited longest first: what the dashboard lists as waiting. */
  attention: Thread[];
  settings: Settings | null;
  /** The settings `currentThread` goes by: a linked thread's are its own computer's. */
  threadSettings: Settings | null;
  /** The project ⌘N starts a thread in. */
  defaultProjectId: string | null;
  openThread: (threadId: string) => void;
  newThread: (projectId: string, workspace: Workspace) => void;
  /** Opens the new thread page filled in from a template, keeping the page's own workspace unless the template sets one. */
  newThreadFromTemplate: (projectId: string, templateId: string) => void;
  /** Every template and worker role. */
  templates: readonly PromptTemplate[];
  openDashboard: () => void;
  openSettings: () => void;
  /** A page of Settings, or what a search found there. */
  openSetting: (section: SettingsSection, show?: ShowSetting) => void;
  openUsageHistory: () => void;
  /** The sidebar, or null on a phone, where it can't be hidden. */
  sidebar: { hidden: boolean; toggle: () => void } | null;
}

const OPEN_ICONS: Record<OpenTarget, LucideIcon> = { editor: SquareCode, terminal: SquareTerminal, finder: FolderOpen };
const OPEN_KEYWORDS: Record<OpenTarget, string[]> = { editor: ["editor", "code", "folder"], terminal: ["terminal", "shell", "folder"], finder: ["finder", "folder", "reveal"] };

const TIER_HEADINGS: Record<ThreadTier, string> = { open: "Threads", snoozed: "Snoozed", settled: "Settled" };

/** The groups the palette shows for what's typed, leaving out empty ones. A page needs a thread on screen. */
export function paletteGroups(input: PaletteInput): PaletteGroup[] {
  const t = input.currentThread;
  if (input.page && isTemplatePage(input.page)) {
    const page = templateProjectsGroup(templateOfPage(input.page), input);
    return [{ ...page, items: findCommands(page.items, input.search) }].filter((g) => g.items.length > 0);
  }
  if (input.page && t) {
    const page = pageGroup(input.page, t, input.threadSettings, input.codexModels);
    return [{ ...page, items: findCommands(page.items, input.search) }].filter((g) => g.items.length > 0);
  }
  return rootGroups(input).filter((g) => g.items.length > 0);
}

/** The command a shortcut runs from the palette's main list, if it shows one. */
export function shortcutCommand(input: PaletteInput, shortcut: Shortcut): PaletteItem | undefined {
  return rootGroups({ ...input, search: "" })
    .flatMap((g) => g.items)
    .find((i) => i.shortcut === shortcut);
}

const findCommands = (items: PaletteItem[], search: string) => rankBy(items, search, (i) => ({ text: i.label, keywords: i.keywords }));

function rootGroups(input: PaletteInput): PaletteGroup[] {
  const t = input.currentThread;
  const groups: PaletteGroup[] = [];
  if (t) groups.push({ heading: "This thread", items: findCommands(threadItems(t, input), input.search) });
  groups.push({ heading: "Go to", items: findCommands(goToItems(input), input.search) });
  groups.push({ heading: "New thread", items: findCommands(newThreadItems(input), input.search) });
  groups.push({ heading: "Templates", items: findCommands(templateItems(input), input.search) });

  const projectName = (id: string) => input.projects.find((p) => p.id === id)?.name ?? "";
  const ranked = rankThreads(input.threads, input.search, projectName);
  for (const tier of ["open", "snoozed", "settled"] as const) {
    groups.push({
      heading: TIER_HEADINGS[tier],
      items: ranked[tier].map((thread) => ({
        id: `thread:${thread.id}`,
        label: thread.title,
        thread: { thread, tier },
        hint: projectName(thread.projectId),
        focuses: true,
        run: () => input.openThread(thread.id),
      })),
    });
    // Settings go below the commands and open threads that say what's typed, in their project's name too,
    // and above what only happens to have the letters.
    if (tier === "open") {
      const says = groups.findLastIndex((g) => g.items.some((i) => saysWords(input.search, [i.label, ...(i.keywords ?? []), i.thread ? i.hint : ""].join(" "))));
      groups.splice(says + 1, 0, { heading: "Settings", items: settingItems(input) });
    }
  }
  return groups;
}

/** The settings that fit best, once two letters are typed. Settings' own search lists them all. */
function settingItems({ search, settings, threads, openSetting }: PaletteInput): PaletteItem[] {
  if (!settings || search.trim().length < 2) return [];
  return findSettings(search, { settings, threads })
    // It has a command under Go to.
    .filter((s) => s.id !== "usage:Usage history")
    .slice(0, 6)
    .map(({ id, label, hint, icon, section, show }) => ({ id: `setting:${id}`, label, hint, icon, focuses: true, run: () => openSetting(section, show) }));
}

/** What can be done to the thread on screen. Rename and the browser need its view. */
function threadItems(t: Thread, { view, titling, compacting, threadSettings: settings, codexModels }: PaletteInput): PaletteItem[] {
  const items: PaletteItem[] = [];
  if (view) items.push({ id: "rename", label: "Rename thread", icon: Pencil, focuses: true, run: view.rename });
  if (!t.assistant) items.push({ id: "regenerate", label: "Regenerate name", icon: Sparkles, disabled: titling.has(t.id), run: () => void regenerateTitle(t.id) });
  // Also with nothing queued yet, while there's a turn or setup for messages to wait for. Ahead of Stop and pause, which the same search finds.
  if (view && (view.queue?.paused || view.queue?.items.length || isBusy(t.status) || isSettingUp(t.status))) {
    const { queue } = view;
    items.push({ id: "queue", label: queueHeld(queue) ? "Resume queue" : "Pause queue", keywords: ["hold", "messages", "waiting", "continue", "unpause"],
      icon: queueHeld(queue) ? Play : Pause, run: () => void toggleQueue(t.id, queue) });
  }
  if (isBusy(t.status)) items.push(
    { id: "stop", label: "Stop current turn", keywords: ["interrupt", "cancel"], icon: Square, run: () => void interruptThread(t.id, false, view?.turnBoundary) },
    { id: "stop-pause", label: "Stop and pause queue", keywords: ["interrupt", "cancel"], icon: OctagonPause, run: () => void interruptThread(t.id, true, view?.turnBoundary) },
  );
  // Only a conversation that has started has anything to compact; one running would take /compact as its next message.
  else if (capabilities(t.provider).compact && t.sessionId && t.settledAt === null && !isSettingUp(t.status) && !compacting.has(t.id)) {
    items.push({ id: "compact", label: "Compact conversation", keywords: ["summarize", "context", "/compact"], icon: FoldVertical, run: () => void compactThread(t.id) });
  }
  if (t.settledAt === null) {
    if (t.snoozedUntil === null) {
      items.push({ id: "snooze", label: "Snooze thread…", icon: AlarmClock, page: "snooze" });
    } else {
      items.push({ id: "unsnooze", label: "Unsnooze thread", icon: AlarmClockOff, run: () => void unsnoozeThread(t.id) });
    }
    // The assistant never settles.
    if (t.assistant) {
      items.push({ id: "new-session", label: "Start a new session", keywords: ["rotate", "fresh", "clear", "context"], icon: RotateCcw, run: () => void startNewSession(t.id) });
    }
    if (!t.assistant) items.push({ id: "settle", label: "Settle thread", keywords: ["done", "finish"], icon: CircleCheck, disabled: isSettingUp(t.status), run: () => void settleThread(t.id) });
    const autoSettle = threadAutoSettles(t, autoSettleDefault(settings));
    if (!t.assistant) items.push({
      id: "auto-settle",
      label: autoSettle ? "Don't settle when PRs are done" : "Settle when PRs are done",
      keywords: ["auto-settle", "automatic", "merged", "closed"],
      icon: GitMerge,
      run: () => void setAutoSettle(t.id, !autoSettle),
    });
  } else {
    items.push({ id: "unsettle", label: "Unsettle thread", icon: Undo2, run: () => void unsettleThread(t.id) });
  }
  const hide = threadHidden(t, settings?.hideFromComputers ?? false);
  if (!t.assistant && offered(t.id, "setHideFromComputers")) items.push({
    id: "hide-from-computers",
    label: hide ? "Show on other computers" : "Hide from other computers",
    keywords: ["linked", "desktop", "visibility"],
    icon: hide ? Monitor : MonitorOff,
    run: () => void setHideFromComputers(t.id, !hide),
  });
  items.push(
    { id: "mode", label: "Change permission mode…", icon: Shield, hint: permissionModeLabel(t.permissionMode), page: "mode" },
    { id: "effort", label: "Change reasoning effort…", icon: Brain, hint: effortLabel(t.effort), page: "effort" },
    { id: "model", label: "Change model…", icon: Cpu, hint: t.model ? modelLabel(t.model, codexModels) : undefined, page: "model" },
  );
  const switchTo = switchChoice(t, settings);
  if (view && switchTo) {
    items.push({ id: "provider", label: `Continue in ${providerLabel(switchTo)}…`, keywords: ["switch", "move", "provider"], icon: ArrowRightLeft, focuses: true, run: () => view.switchProvider(switchTo) });
  }
  if (view) {
    items.push({
      id: "browser",
      label: panelActionLabel(view.browserAction, "browser"),
      keywords: ["browser panel", "toggle"],
      icon: Globe,
      run: view.toggleBrowser,
    });
  }
  for (const target of ["editor", "terminal", "finder"] as const) {
    items.push({ id: `open-${target}`, label: openInLabel(t.id, target, settings), keywords: OPEN_KEYWORDS[target], icon: OPEN_ICONS[target], run: () => void openThreadIn(t.id, target, settings) });
  }
  return items;
}

function goToItems(input: PaletteInput): PaletteItem[] {
  const items: PaletteItem[] = [{ id: "dashboard", label: "Dashboard", keywords: ["home", "waiting", "ready", "overview", "need you"], icon: LayoutDashboard, shortcut: "dashboard", focuses: true, run: input.openDashboard }];
  // Not the one on screen, which doesn't wait on the user.
  const next = input.attention.find((t) => t.id !== input.currentThread?.id);
  if (next) {
    items.push({
      id: "need-you",
      label: "Go to the thread that needs you",
      keywords: ["attention", "waiting", "next"],
      icon: BellDot,
      hint: next.title,
      focuses: true,
      run: () => input.openThread(next.id),
    });
  }
  // The user's way back to the assistant from anywhere, or to setting one up.
  const assistants = input.threads.filter(t => t.assistant);
  for (const assistant of assistants) {
    if (assistant.id !== input.currentThread?.id) items.push({ id: assistants.length === 1 ? "assistant" : `assistant-${assistant.id}`, label: assistants.length === 1 ? "Open the assistant" : `Open assistant · ${assistant.title}`, keywords: ["jarvis", "talk", "delegate"], icon: Sparkles, focuses: true, run: () => input.openThread(assistant.id) });
  }
  if (!assistants.length) {
    items.push({ id: "assistant-setup", label: "Set up the assistant", keywords: ["jarvis", "talk", "delegate"], icon: Sparkles, focuses: true, run: () => input.openSetting("assistant") });
  }
  items.push({ id: "settings", label: "Settings", keywords: ["preferences", "options"], icon: SettingsIcon, shortcut: "settings", focuses: true, run: input.openSettings });
  items.push({ id: "usage-history", label: "Usage history", keywords: ["cost", "spend", "limit", "plan"], icon: ChartColumn, focuses: true, run: input.openUsageHistory });
  if (input.sidebar) {
    const { hidden, toggle } = input.sidebar;
    items.push({ id: "sidebar", label: hidden ? "Show sidebar" : "Hide sidebar", keywords: ["collapse", "expand", "toggle", "panel"], icon: PanelLeft, shortcut: "sidebar", run: toggle });
  }
  items.push({
    id: "perf-monitor",
    label: perfMonitorEnabled() ? "Hide performance monitor" : "Show performance monitor",
    keywords: ["profiler", "slow", "lag", "jank", "fps"],
    icon: Activity,
    run: togglePerfMonitor,
  });
  return items;
}

function newThreadItems(input: PaletteInput): PaletteItem[] {
  return input.projects.flatMap((p): PaletteItem[] => p.id === NO_PROJECT ? [{
    id: `new:${p.id}`,
    label: "New thread without a project",
    keywords: ["no project", "general"],
    icon: HardDrive,
    shortcut: p.id === input.defaultProjectId ? "new-thread" : undefined,
    focuses: true,
    run: () => input.newThread(p.id, "local"),
  }] : [
    {
      id: `new:${p.id}`,
      label: `New thread in ${p.name}`,
      keywords: ["worktree", "start", "create"],
      icon: GitBranch,
      hint: "Worktree",
      shortcut: p.id === input.defaultProjectId ? "new-thread" : undefined,
      focuses: true,
      run: () => input.newThread(p.id, "worktree"),
    },
    {
      id: `new-local:${p.id}`,
      label: `New thread in ${p.name}`,
      keywords: ["local", "project folder", "no worktree", "start", "create"],
      icon: HardDrive,
      hint: "Project folder",
      focuses: true,
      run: () => input.newThread(p.id, "local"),
    },
  ]);
}

/**
 * A thread to start from each template. A project's own starts in that project; a global one asks
 * which project, unless there's only one.
 */
function templateItems(input: PaletteInput): PaletteItem[] {
  const projectName = (id: string) => input.projects.find((p) => p.id === id)?.name;
  // Already by name, as the store lists them.
  return input.templates
    .filter((t) => t.kind === "template")
    .flatMap((t): PaletteItem[] => {
      const base = { id: `template:${t.id}`, label: t.name, keywords: ["template", "new thread", "start"], icon: FileText };
      const only = input.projects.length === 1 ? input.projects[0].id : null;
      const projectId = t.projectId ?? only;
      if (projectId) {
        const name = projectName(projectId);
        if (!name) return [];
        return [{ ...base, hint: name, focuses: true, run: () => input.newThreadFromTemplate(projectId, t.id) }];
      }
      if (!input.projects.length) return [];
      return [{ ...base, hint: "Choose a project", page: `template:${t.id}` }];
    });
}

/** The projects to start a global template in, the one ⌘N would use first. */
function templateProjectsGroup(templateId: string, input: PaletteInput): PaletteGroup {
  const t = input.templates.find((x) => x.id === templateId);
  const projects = [...input.projects].sort((a, b) => Number(b.id === input.defaultProjectId) - Number(a.id === input.defaultProjectId));
  return {
    heading: "Projects",
    items: t
      ? projects.map((p) => ({ id: `template-in:${p.id}`, label: p.name, icon: GitBranch, focuses: true, run: () => input.newThreadFromTemplate(p.id, t.id) }))
      : [],
  };
}

/** The choices on one of the palette's pages, for the thread on screen. */
function pageGroup(page: ThreadPage, t: Thread, settings: Settings | null, codexModels: PaletteInput["codexModels"]): PaletteGroup {
  const choices = (): PaletteItem[] => {
    switch (page) {
      case "snooze":
        return snoozeChoices(settings).map((m) => ({ id: `snooze:${m}`, label: snoozeLabel(m), icon: AlarmClock, run: () => void snoozeThread(t.id, m) }));
      case "mode":
        return permissionModes(t.provider).map((m) => ({ id: `mode:${m.value}`, label: m.label, description: m.description, checked: m.value === t.permissionMode, run: () => void setPermissionMode(t.id, m.value) }));
      case "effort":
        return EFFORT_LEVELS.map((e) => ({ id: `effort:${e.value}`, label: e.label, checked: e.value === t.effort, run: () => void setEffort(t.id, e.value) }));
      case "model":
        // Only its provider's models: see "Continue in" for the other's.
        return modelOptions(t.model, [t.provider], codexModels).map((m) => ({ id: `model:${m.value}`, label: m.label, checked: m.value === t.model, run: () => void setModel(t.id, m.value) }));
    }
  };
  return { heading: PAGE_TITLES[page], items: choices() };
}
