import { type CSSProperties, useRef, useState } from "react";
import { PanelLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { count } from "./activity";
import { isMac, shortcutLabel } from "./shortcuts";

/** Set while the sidebar is hidden. Kept like its width: it's layout for this window, not a preference. */
export const SIDEBAR_HIDDEN_KEY = "nimis.sidebarHidden";

const SIDEBAR_ID = "sidebar";

export function loadSidebarHidden(storage: Pick<Storage, "getItem">): boolean {
  try {
    return storage.getItem(SIDEBAR_HIDDEN_KEY) === "true";
  } catch {
    return false;
  }
}

/** Saves whether it's hidden; shown, the default, is stored as no value. */
export function saveSidebarHidden(storage: Pick<Storage, "setItem" | "removeItem">, hidden: boolean): void {
  try {
    if (hidden) storage.setItem(SIDEBAR_HIDDEN_KEY, "true");
    else storage.removeItem(SIDEBAR_HIDDEN_KEY);
  } catch {
    // Storage can be full or disabled; the sidebar just comes back after a restart.
  }
}

/**
 * The attributes that size the sidebar, and move it out of view while hidden. It keeps its size and isn't
 * `display: none`, so its scroll position survives; `invisible` takes it out of the tab order.
 */
export function sidebarProps(hidden: boolean, width: number): { id: string; className?: string; style: CSSProperties } {
  return { id: SIDEBAR_ID, className: hidden ? "invisible" : undefined, style: { width, marginLeft: hidden ? -width : undefined } };
}

/** Whether the sidebar is hidden. On a phone it never is: there it takes turns with the open view instead. */
export function useSidebarHidden(narrow: boolean) {
  const [saved, setSaved] = useState(() => loadSidebarHidden(localStorage));
  const button = useRef<HTMLButtonElement>(null);
  const hidden = saved && !narrow;
  return {
    hidden,
    button,
    toggle: () => {
      if (narrow) return;
      // Focus inside the sidebar would be lost with it.
      if (!hidden && document.getElementById(SIDEBAR_ID)?.contains(document.activeElement)) button.current?.focus();
      // The command palette hands focus back as it closes, which fails if it was opened from the sidebar.
      else if (!hidden && document.activeElement?.closest("[role=dialog]"))
        setTimeout(() => {
          if (document.activeElement === document.body) button.current?.focus();
        }, 0);
      setSaved(!hidden);
      saveSidebarHidden(localStorage, !hidden);
    },
  };
}

/**
 * Hides and shows the sidebar, from the left end of the strip across the window's top. The same button does
 * both, so it keeps the focus. The strip already counts this computer's threads that need the user; those on
 * linked desktops (`linkedNeeds`) are only in the sidebar, so while it's hidden the button marks them.
 */
export function SidebarToggle({ sidebar, linkedNeeds, mac = isMac }: {
  sidebar: Pick<ReturnType<typeof useSidebarHidden>, "hidden" | "toggle" | "button">;
  linkedNeeds: number;
  mac?: boolean;
}) {
  const { hidden, toggle, button } = sidebar;
  const needs = hidden && linkedNeeds > 0 ? `${count(linkedNeeds, "update")} on linked devices` : null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          ref={button}
          variant="ghost"
          size="icon-xs"
          aria-label={needs ? `Sidebar, ${needs}` : "Sidebar"}
          aria-expanded={!hidden}
          aria-controls={SIDEBAR_ID}
          // On a Mac it sits right of the window's controls.
          className={cn("relative mr-auto text-muted-foreground pointer-coarse:size-8", mac ? "ml-20" : "ml-2")}
          onClick={toggle}
        >
          <PanelLeft className="size-4" />
          {needs && <span className="absolute top-0 right-0 size-2 rounded-full bg-info ring-2 ring-background" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {hidden ? "Show" : "Hide"} sidebar ({shortcutLabel("sidebar", mac)}){needs && ` · ${needs}`}
      </TooltipContent>
    </Tooltip>
  );
}
