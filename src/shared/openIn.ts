/** Where a thread's folder can be opened from its header and its right-click menu. */
export type OpenTarget = "editor" | "terminal" | "finder";

/** An editor or terminal nimis knows how to open a folder in. */
export interface OpenAppPreset {
  id: string;
  label: string;
  /** The macOS app, opened with `open -a <app> <folder>`; null if it isn't on macOS. */
  macApp: string | null;
  /** An editor's command that opens a folder in it elsewhere, given the folder as its argument; null for a terminal. */
  cli: string | null;
  /** A terminal's command on Linux and the arguments that start it in a folder. */
  linux?: { command: string; folderArgs: (folder: string) => string[] };
}

export const EDITORS: readonly OpenAppPreset[] = [
  { id: "vscode", label: "VS Code", macApp: "Visual Studio Code", cli: "code" },
  { id: "cursor", label: "Cursor", macApp: "Cursor", cli: "cursor" },
  { id: "zed", label: "Zed", macApp: "Zed", cli: "zed" },
];

/** On Linux, "terminal" is the desktop's default terminal. */
export const TERMINALS: readonly OpenAppPreset[] = [
  { id: "terminal", label: "Terminal", macApp: "Terminal", cli: null },
  { id: "iterm", label: "iTerm", macApp: "iTerm", cli: null },
  { id: "ghostty", label: "Ghostty", macApp: "Ghostty", cli: null, linux: { command: "ghostty", folderArgs: (folder) => [`--working-directory=${folder}`] } },
  { id: "gnome-terminal", label: "GNOME Terminal", macApp: null, cli: null, linux: { command: "gnome-terminal", folderArgs: (folder) => [`--working-directory=${folder}`] } },
  { id: "konsole", label: "Konsole", macApp: null, cli: null, linux: { command: "konsole", folderArgs: (folder) => ["--workdir", folder] } },
];

/** The choice that runs the command in the editor or terminal command setting instead of a preset. */
export const CUSTOM_APP = "custom";

/** The editors or terminals nimis knows; on macOS, given `platform`, only those there. */
export function openPresets(target: "editor" | "terminal", platform?: string): readonly OpenAppPreset[] {
  const presets = target === "editor" ? EDITORS : TERMINALS;
  return platform === "darwin" ? presets.filter((p) => p.macApp) : presets;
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
