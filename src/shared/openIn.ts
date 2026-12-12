/** Where a thread's folder can be opened from its header and its right-click menu. */
export type OpenTarget = "editor" | "terminal" | "finder";

/** An editor or terminal nimis knows how to open a folder in. */
export interface OpenAppPreset {
  id: string;
  label: string;
  /** The macOS app, opened with `open -a <app> <folder>`. */
  macApp: string;
  /** The command that opens a folder in it elsewhere, given the folder as its argument; null if it's macOS only. */
  cli: string | null;
}

export const EDITORS: readonly OpenAppPreset[] = [
  { id: "vscode", label: "VS Code", macApp: "Visual Studio Code", cli: "code" },
  { id: "cursor", label: "Cursor", macApp: "Cursor", cli: "cursor" },
  { id: "zed", label: "Zed", macApp: "Zed", cli: "zed" },
];

export const TERMINALS: readonly OpenAppPreset[] = [
  { id: "terminal", label: "Terminal", macApp: "Terminal", cli: null },
  { id: "iterm", label: "iTerm", macApp: "iTerm", cli: null },
  { id: "ghostty", label: "Ghostty", macApp: "Ghostty", cli: null },
];

/** The choice that runs the command in the editor or terminal command setting instead of a preset. */
export const CUSTOM_APP = "custom";

export function openPresets(target: "editor" | "terminal"): readonly OpenAppPreset[] {
  return target === "editor" ? EDITORS : TERMINALS;
}

/** The editor and terminal chosen in Settings, which the open buttons and menu entries are named after. */
export interface OpenApps {
  editor: string;
  terminal: string;
}

/** The app a thread's folder opens in: the editor or terminal chosen in Settings (null until they've loaded), or Finder. */
function openAppName(target: OpenTarget, apps: OpenApps | null): string {
  if (target === "finder") return "Finder";
  const preset = openPresets(target).find((p) => p.id === apps?.[target]);
  return preset ? preset.label : `your ${target}`;
}

/** What the open button and menu entry say, for the editor or terminal chosen in Settings (null until they've loaded). */
export function openLabel(target: OpenTarget, apps: OpenApps | null): string {
  return `${target === "finder" ? "Show" : "Open"} in ${openAppName(target, apps)}`;
}

/** What a device using nimis from afar is told once the folder opened, on the Mac's screen. */
export function openedNote(target: OpenTarget, apps: OpenApps | null): string {
  return `${target === "finder" ? "Shown" : "Opened"} in ${openAppName(target, apps)} on the Mac.`;
}
