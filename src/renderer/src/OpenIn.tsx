import { FolderOpen, SquareCode, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { type OpenApps, openLabel, type OpenTarget } from "@shared/openIn";
import { hostPlatform } from "./hostPlatform";
import { openThreadIn } from "./threadActions";

const ICONS: Record<OpenTarget, ReactNode> = { editor: <SquareCode />, terminal: <SquareTerminal />, finder: <FolderOpen /> };

/**
 * The entries for opening a thread's folder (worktree or project folder) in the editor, the terminal
 * and the file manager, after a separator: in a sidebar row's right-click menu, or the thread header's More menu.
 * From a phone too: they open on the Mac's screen.
 */
export function OpenInMenuItems({ threadId, apps, menu = "context", folder }: { threadId: string; apps: OpenApps | null; menu?: "context" | "dropdown"; folder?: string }) {
  const [Item, Separator] = menu === "context" ? [ContextMenuItem, ContextMenuSeparator] : [DropdownMenuItem, DropdownMenuSeparator];
  return (
    <>
      <Separator />
      {(["editor", "terminal", "finder"] as const).map((target) => (
        <Item key={target} title={folder} onSelect={() => openThreadIn(threadId, target, apps)}>
          {ICONS[target]} {openLabel(target, apps, hostPlatform())}
        </Item>
      ))}
    </>
  );
}
