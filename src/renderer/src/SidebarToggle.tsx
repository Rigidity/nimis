import { useRef, useState } from "react";
import { PanelLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { count } from "./activity";
import { isMac, shortcutLabel } from "./shortcuts";

/** Set while the sidebar is hidden. Kept like its width: it's layout for this window, not a preference. */
export const SIDEBAR_HIDDEN_KEY = "nimis.sidebarHidden";

/** The sidebar's element, for the button that controls it. */
export const SIDEBAR_ID = "sidebar";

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
 * Whether the sidebar's shortcut does anything now. A held key would flicker it, and an open menu or popover
 * (`overlay`) may be anchored in it. The command palette is a dialog too, but closes for the shortcut.
 */
export function sidebarShortcutApplies(now: { repeat: boolean; paletteOpen: boolean; overlay: boolean }): boolean {
  return !now.repeat && (now.paletteOpen || !now.overlay);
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
      if (!hidden && document.activeElement?.closest(`#${SIDEBAR_ID}`)) button.current?.focus();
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
  sidebar: ReturnType<typeof useSidebarHidden>;
  linkedNeeds: number;
  mac?: boolean;
}) {
  const { hidden, toggle, button } = sidebar;
  const needs = hidden && linkedNeeds > 0 ? `${count(linkedNeeds, "update")} on linked computers` : null;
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
          // On a Mac it sits right of the window's controls. Elsewhere it clears a phone's camera cutout.
          className={cn("relative mr-auto text-muted-foreground pointer-coarse:size-8", mac ? "ml-20" : "ml-[calc(0.5rem+env(safe-area-inset-left))]")}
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
