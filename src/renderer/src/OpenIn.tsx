import { FolderOpen, SquareCode, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openLabel, type OpenTarget } from "@shared/openIn";
import type { Settings, Thread } from "@shared/types";
import { showError } from "./errors";

/** The editor and terminal chosen in Settings, which the buttons and menu entries are named after. */
export type OpenApps = Pick<Settings, "editor" | "terminal">;

const ICONS: Record<OpenTarget, ReactNode> = { editor: <SquareCode />, terminal: <SquareTerminal />, finder: <FolderOpen /> };

function openThreadIn(threadId: string, target: OpenTarget): void {
  window.nimis.openThreadIn(threadId, target).catch(showError);
}

/** What opening in `target` is called; `apps` is null until the settings have loaded. */
function label(target: OpenTarget, apps: OpenApps | null): string {
  return openLabel(target, target === "finder" ? undefined : apps?.[target]);
}

/** One of the thread header's open buttons: an icon, and the folder's name on the project folder's Finder button. */
function OpenButton({ thread, target, apps, children }: { thread: Thread; target: OpenTarget; apps: OpenApps | null; children?: ReactNode }) {
  const text = label(target, apps);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button className="flex items-center gap-1.5 hover:text-foreground" aria-label={text} onClick={() => openThreadIn(thread.id, target)}>
          {ICONS[target]}
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>
        {text}: {thread.cwd}
      </TooltipContent>
    </Tooltip>
  );
}

/** The thread header's buttons that open its folder (worktree or project folder) in Finder, the editor and the terminal. */
export function OpenInButtons({ thread, apps, folderName }: { thread: Thread; apps: OpenApps | null; folderName?: string }) {
  return (
    <span className="flex items-center gap-2.5">
      <OpenButton thread={thread} target="finder" apps={apps}>
        {folderName}
      </OpenButton>
      <OpenButton thread={thread} target="editor" apps={apps} />
      <OpenButton thread={thread} target="terminal" apps={apps} />
    </span>
  );
}

/** A sidebar row's right-click entries for opening the thread's folder, after a separator. */
export function OpenInMenuItems({ threadId, apps }: { threadId: string; apps: OpenApps | null }) {
  return (
    <>
      <ContextMenuSeparator />
      {(["editor", "terminal", "finder"] as const).map((target) => (
        <ContextMenuItem key={target} onSelect={() => openThreadIn(threadId, target)}>
          {ICONS[target]} {label(target, apps)}
        </ContextMenuItem>
      ))}
    </>
  );
}
