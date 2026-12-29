import { FolderOpen, SquareCode, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import type { OpenApps, OpenTarget } from "@shared/openIn";
import { openInLabel, openThreadIn } from "./threadActions";

const ICONS: Record<OpenTarget, ReactNode> = { editor: <SquareCode />, terminal: <SquareTerminal />, finder: <FolderOpen /> };

/**
 * The entries for opening a thread's folder (worktree or project folder) in the editor, the terminal
 * and the file manager, after a separator: in a sidebar row's right-click menu, or the thread header's More menu.
 * From a phone too: they open on the Mac's screen.
 */
export function OpenInMenuItems({ threadId, apps, menu = "context", folder, disabled }: { threadId: string; apps: OpenApps | null; menu?: "context" | "dropdown"; folder?: string; disabled?: boolean }) {
  const [Item, Separator] = menu === "context" ? [ContextMenuItem, ContextMenuSeparator] : [DropdownMenuItem, DropdownMenuSeparator];
  return (
    <>
      <Separator />
      {(["editor", "terminal", "finder"] as const).map((target) => (
        <Item key={target} title={folder} disabled={disabled} onSelect={() => openThreadIn(threadId, target, apps)}>
          {ICONS[target]} {openInLabel(threadId, target, apps)}
        </Item>
      ))}
    </>
  );
}
