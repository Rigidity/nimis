import { Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { BUILT_IN_PALETTES, type DerivedPalette, derivedPalettes, derivePalette, type PaletteMode, type Theme, type ThemeChoice } from "@shared/theme";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { pickTheme, setOwnTheme, useThemeState } from "./appearance";
import { showError } from "./errors";
import { IconButton, SettingRow } from "./FormParts";

const BUILT_INS: { choice: ThemeChoice; name: string; description: string; modes: PaletteMode[] }[] = [
  { choice: "system", name: "System", description: "Light or Dark, as the device is set.", modes: ["light", "dark"] },
  { choice: "light", name: "Light", description: "Always light.", modes: ["light"] },
  { choice: "dark", name: "Dark", description: "Always dark.", modes: ["dark"] },
];

/** A palette in miniature: its page, a panel with text on it and its accent. */
function Swatch({ vars }: { vars: DerivedPalette["vars"] }) {
  return (
    <span className="flex h-9 min-w-0 flex-1 items-center gap-1 px-1.5 max-md:px-1" style={{ background: vars.background }}>
      <span className="flex h-5 flex-1 items-center rounded-sm px-1 text-[10px] leading-none font-semibold" style={{ background: vars.card, color: vars.foreground }}>Aa</span>
      <span className="size-2.5 shrink-0 rounded-full" style={{ background: vars.primary }} />
    </span>
  );
}

function describe(theme: Theme, palettes: DerivedPalette[]): string {
  const modes = theme.light && theme.dark ? "Follows the device’s light or dark setting." : theme.dark ? "Always dark." : "Always light.";
  // A color can move more than once (as text, as a fill, as a button), but it's still one color.
  const moved = palettes.reduce((n, { corrections }) => n + new Set(corrections.map((c) => c.color.replace(/ as .*/, ""))).size, 0);
  return moved ? `${modes} ${moved} ${moved === 1 ? "color was" : "colors were"} adjusted to stay readable.` : modes;
}

/** Settings → Appearance: the built-ins, then the saved themes. A paired device can have a choice of its own. */
export function AppearanceSettings() {
  const state = useThemeState();
  const [deleting, setDeleting] = useState<Theme | null>(null);
  const choice = state.own ?? state.shared;
  const paired = state.own !== undefined;
  // Working out a palette takes a few milliseconds, too long to repeat for every answer that changes no theme.
  const options = useMemo(() => [
    ...BUILT_INS.map((b) => ({ ...b, palettes: b.modes.map((mode) => derivePalette(BUILT_IN_PALETTES[mode], mode)), theme: null })),
    ...state.themes.map((theme) => {
      const palettes = derivedPalettes(theme);
      return { choice: theme.id, name: theme.name, description: describe(theme, palettes), theme, palettes };
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- each answer brings new objects for the same themes
  ], [JSON.stringify(state.themes)]);
  return (
    <>
      {paired && (
        <Card className="gap-0 py-0">
          <SettingRow id="own-theme" title="Use a different theme on this device" description="Off, it shows the computer’s theme, and picking one here changes both." compact>
            <Checkbox id="own-theme" checked={state.own !== null} onCheckedChange={(on) => void setOwnTheme(on === true).catch(showError)} />
          </SettingRow>
        </Card>
      )}
      <Card className="gap-0 py-0">
        <RadioGroup aria-label="Theme" value={choice} onValueChange={(next) => void pickTheme(next).catch(showError)} className="gap-0">
          {options.map(({ choice: value, name, description, palettes, theme }) => (
            <div key={value} className="flex items-center gap-3 px-4.5 py-3 not-first:border-t">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                <RadioGroupItem value={value} aria-describedby={`theme-${value}`} />
                <span aria-hidden className="flex w-28 shrink-0 overflow-hidden rounded-md border max-md:w-24">
                  {palettes.map(({ mode, vars }) => <Swatch key={mode} vars={vars} />)}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{name}</span>
                  <span id={`theme-${value}`} className="block text-xs text-muted-foreground">{description}</span>
                </span>
              </label>
              {theme && <IconButton label={`Delete ${name}`} onClick={() => setDeleting(theme)}><Trash2 /></IconButton>}
            </div>
          ))}
        </RadioGroup>
      </Card>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>Devices that use it go back to the computer’s theme, or to System.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleting && void window.nimis.deleteTheme(deleting.id).catch(showError)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
