import { modelPickerOpen, useCodexModels } from "./codexModels";
// The ⌘K command palette: jump to a thread, start one, act on the open thread, or go to Settings.
// What it lists is worked out in paletteCommands.ts; this draws it and runs what's picked.

import { AlarmClock, Check, CircleCheck } from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { PromptTemplate } from "@shared/templates";
import type { Project, Settings, TaskCounts, Thread, Workspace } from "@shared/types";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { waitingOnUser } from "./activity";
import { type Page, pageTitle, type PaletteInput, type PaletteItem, paletteGroups, shortcutCommand, type ThreadCommands } from "./paletteCommands";
import { useReturnFocus } from "./returnFocus";
import { shortcutFor, shortcutLabel } from "./shortcuts";
import { ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";

export type { ThreadCommands } from "./paletteCommands";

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
  /** Threads whose session is compacting its conversation right now. */
  compacting: ReadonlySet<string>;
  /** What each thread's session is running, by thread id. */
  tasks: Readonly<Record<string, TaskCounts>>;
  /** Threads stopped until the user acts, the one that has waited longest first. */
  attention: Thread[];
  isSeen: (t: Thread) => boolean;
  settings: Settings | null;
  /** The settings the thread on screen goes by, which are its own computer's. */
  threadSettings: Settings | null;
  /** The project ⌘N starts a thread in. */
  defaultProjectId: string | null;
  openThread: (threadId: string) => void;
  newThread: (projectId: string, workspace: Workspace) => void;
  /** Opens the new thread page filled in from a template. */
  newThreadFromTemplate: (projectId: string, templateId: string) => void;
  /** Every template and worker role. */
  templates: readonly PromptTemplate[];
  openDashboard: () => void;
  openSettings: () => void;
  /** A page of Settings, or what a search found there. */
  openSetting: PaletteInput["openSetting"];
  openUsageHistory: () => void;
  sidebar: PaletteInput["sidebar"];
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<Page | null>(null);
  /** The highlighted item's id. */
  const [selected, setSelected] = useState("");
  /** The command picked put the focus somewhere itself (see PaletteItem.focuses). */
  const movedFocus = useRef(false);
  const returnFocus = useReturnFocus();

  // Each time it opens, it starts from the main list with nothing typed.
  useEffect(() => {
    if (props.open) movedFocus.current = false;
    else {
      setSearch("");
      setPage(null);
    }
  }, [props.open]);

  const thread = props.currentThread;
  const view = props.threadCommands.current;
  const pickingCodex = props.open && page === "model" && thread?.provider === "codex";
  useEffect(() => modelPickerOpen(pickingCodex), [pickingCodex]);
  const input: PaletteInput = {
    codexModels: useCodexModels(),
    page,
    search,
    projects: props.projects,
    threads: props.threads,
    currentThread: thread,
    // The view's commands, only once it's the view of the thread on screen.
    view: view && view.threadId === thread?.id ? view : null,
    titling: props.titling,
    compacting: props.compacting,
    attention: props.attention,
    settings: props.settings,
    threadSettings: props.threadSettings,
    defaultProjectId: props.defaultProjectId,
    openThread: props.openThread,
    newThread: props.newThread,
    newThreadFromTemplate: props.newThreadFromTemplate,
    templates: props.templates,
    openDashboard: props.openDashboard,
    openSettings: props.openSettings,
    openSetting: props.openSetting,
    openUsageHistory: props.openUsageHistory,
    sidebar: props.sidebar,
  };
  const groups = props.open ? paletteGroups(input) : [];
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));

  // What's typed, or a new page, highlights the first item; so does the highlighted one going away.
  // Otherwise the highlight stays put as the list changes underneath it.
  // The first that can be picked, as cmdk would choose, so the two agree.
  const first = groups.flatMap((g) => g.items).find((i) => !i.disabled)?.id ?? "";
  useEffect(() => setSelected(first), [page, search, props.open]);
  useEffect(() => {
    if (!ids.includes(selected)) setSelected(first);
  });

  const choose = (item: PaletteItem) => {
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

  // ⌘N and ⌘, while it's open run their commands from here, so the focus goes where they put it.
  // (⌘K is left to the app, which closes the palette.)
  const onKeyDown = (e: KeyboardEvent) => {
    const shortcut = shortcutFor(e);
    if (shortcut !== "new-thread" && shortcut !== "settings") return;
    e.preventDefault();
    e.stopPropagation();
    const item = shortcutCommand(input, shortcut);
    if (item) choose(item);
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        // No closing animation, so the palette is gone right away and a command that moves the focus runs at once.
        className="top-[18%] translate-y-0 overflow-hidden p-0 data-[state=closed]:animate-none! sm:max-w-xl"
        showCloseButton={false}
        onKeyDown={onKeyDown}
        onEscapeKeyDown={(e) => {
          // Escape on a page goes back to the main list.
          if (page) {
            e.preventDefault();
            setPage(null);
            setSearch("");
          }
        }}
        onOpenAutoFocus={returnFocus.onOpenAutoFocus}
        onCloseAutoFocus={(e) => {
          if (movedFocus.current) e.preventDefault();
          else returnFocus.onCloseAutoFocus(e);
          movedFocus.current = false;
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">Jump to a thread, start one, run a command or find a setting.</DialogDescription>
        {/* Filtered in paletteCommands.ts, so open threads stay above snoozed and settled ones. cmdk's
            Ctrl+N/J/K/P list keys are off: off a Mac, Ctrl+N and Ctrl+K are the app's shortcuts. */}
        <Command
          shouldFilter={false}
          vimBindings={false}
          loop
          value={selected}
          onValueChange={setSelected}
          className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
        >
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={page ? pageTitle(page, props.templates) : "Search threads, commands and settings…"}
            onKeyDown={(e) => {
              if (e.key === "Backspace" && !search && page) {
                e.preventDefault();
                setPage(null);
              }
            }}
          />
          <CommandList className="max-h-[min(420px,60vh)]">
            <CommandEmpty>Nothing matches.</CommandEmpty>
            {groups.map((g) => (
              <CommandGroup key={g.heading} heading={g.heading}>
                {g.items.map((item) => (
                  <CommandItem key={item.id} value={item.id} title={item.description} disabled={item.disabled} onSelect={() => choose(item)}>
                    <ItemIcon item={item} tasks={props.tasks} isSeen={props.isSeen} />
                    <span className="truncate">{item.label}</span>
                    <span className="ml-auto flex max-w-2/5 shrink-0 sm:max-w-1/2 items-center gap-2 pl-2">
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

/** A command's icon, or a thread's status: as in the sidebar for an open thread, else snoozed or settled. */
function ItemIcon({ item, tasks, isSeen }: { item: PaletteItem; tasks: Readonly<Record<string, TaskCounts>>; isSeen: (t: Thread) => boolean }) {
  if (item.thread) {
    const { thread: t, tier } = item.thread;
    if (tier === "snoozed") return <AlarmClock />;
    if (tier === "settled") return <CircleCheck />;
    return <ThreadStatusIcon indicator={threadIndicator(t.status, waitingOnUser(t, isSeen, tasks[t.id]), tasks[t.id])} />;
  }
  // Choices on a page line up with each other, with or without an icon.
  return item.icon ? <item.icon /> : <span className="size-4 shrink-0" />;
}
