// The theme tools agents have: reading the user's themes, and making, changing, showing and deleting them
// when the user asks. What a theme may hold is checked in themes.ts, and its contrast in shared/theme.ts.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { BUILT_IN_CHOICES, derivedPalettes, isBuiltInChoice, MAX_THEME_IMAGE_BYTES, MAX_THEME_IMAGE_SIDE, type Theme, type ThemeChoice } from "@shared/theme";
import type { Backend } from "./backend";
import { readThemeImage } from "./localLink";
import type { DefineTool } from "./mcp";
import { checkThemeImage, checkThemeImageSize } from "./themeImages";
import { paletteShape, themeName, type ThemeEdit } from "./themes";

const palette = (what: string) => paletteShape.nullish().describe(what);

const themeChangeShape = {
  action: z.enum(["create", "update", "apply", "delete"]).describe("create and update also show the theme at once, unless only its name changes."),
  theme: z.string().optional().describe('A saved theme\'s id from get_themes, for update, apply and delete. apply also takes "system", "light" or "dark".'),
  name: themeName.optional().describe("Required to create. A name in use gets a number."),
  light: palette("Colors when the device is light, as solid #rrggbb. Give both palettes unless the user wants one appearance. In update, a palette replaces the old one and null removes it."),
  dark: palette("Colors when the device is dark."),
  image: z.string().nullish().describe(`Background image: "attached" for the newest image the user attached in this thread, or the absolute path of one in your working folder, a project or the home folder. Still PNG, JPEG or WebP, up to ${MAX_THEME_IMAGE_SIDE} px and ${MAX_THEME_IMAGE_BYTES / 1e6} MB. null removes it.`),
  device: z.string().optional().describe("Show it only on this paired device (id or name from get_themes). If others show the theme too, update leaves it alone and saves a changed copy for this one. Omit to show it on the computer and every paired device."),
};
type ThemeChange = z.infer<z.ZodObject<typeof themeChangeShape>>;

/** Which of the inputs an action takes; anything else is refused rather than ignored. */
const TAKES: Record<ThemeChange["action"], (keyof ThemeChange)[]> = {
  create: ["name", "light", "dark", "image", "device"],
  update: ["theme", "name", "light", "dark", "image", "device"],
  apply: ["theme", "device"],
  delete: ["theme"],
};

const describeChoice = (backend: Backend, choice: ThemeChoice) =>
  isBuiltInChoice(choice) ? choice : { id: choice, name: backend.themes.must(choice).name };

/** A device by id, or by a name only one has. */
function pairedDevice(backend: Backend, given: string) {
  const devices = backend.themes.devices();
  const named = devices.filter((d) => d.name.toLowerCase() === given.trim().toLowerCase());
  const device = devices.find((d) => d.id === given) ?? (named.length === 1 ? named[0] : undefined);
  if (device) return device;
  if (named.length) throw new Error(`Several paired devices are named ${given}. Use an id from get_themes.`);
  throw new Error(devices.length ? `No paired device is named that. There's ${devices.map((d) => d.name).join(", ")}.` : "No device is paired with Nimis.");
}

async function imageFor(backend: Backend, self: string, image: string): Promise<Buffer> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(image)) throw new Error("Give an image file on this computer, not an address. Save it in your working folder first.");
  if (image !== "attached") {
    return readThemeImage(image, { home: homedir(), ...backend.localFileRoots(), own: backend.activeCaller(self).cwd });
  }
  const path = backend.attachedImage(self);
  if (!path) throw new Error("The user hasn't attached an image in this thread.");
  try {
    checkThemeImageSize(statSync(path).size);
    const data = readFileSync(path);
    checkThemeImage(data);
    return data;
  } catch (err) {
    // The agent saw this image but was never told its path, which it needs to scale it down.
    throw new Error(`${(err as Error).message} The file is ${path}. Save a changed copy in your working folder, give its path, and delete the copy once the theme has it.`);
  }
}

/** What was moved so it can be read, for the agent to tell the user or to choose again. */
function adjusted(theme: Theme) {
  return derivedPalettes(theme).flatMap(({ corrections }) => corrections).map((c) => ({
    palette: c.palette, color: c.color, from: c.from, to: c.to,
    ...(c.contrast && { contrast: `${c.contrast.before.toFixed(1)} to ${c.contrast.after.toFixed(1)}` }),
  }));
}

async function changeTheme(backend: Backend, self: string, change: ThemeChange, userRequested = false, signal?: AbortSignal) {
  backend.activeCaller(self, true);
  if (!userRequested) throw new Error("Change themes only when the user asked you to, with userRequested.");
  const { action, theme: id, name, light, dark, image } = change;
  const extra = Object.entries(change).filter(([key, value]) => value !== undefined && key !== "action" && !TAKES[action].includes(key as keyof ThemeChange)).map(([key]) => key);
  if (extra.length) throw new Error(`${action} doesn't take ${extra.join(" or ")}.`);
  if (action !== "create" && !id) throw new Error("Give theme.");
  if (action === "update" && [name, light, dark, image].every((v) => v === undefined)) throw new Error("Give what to change, or use apply to show it.");
  const renames = action === "update" && [light, dark, image].every((v) => v === undefined);
  if (renames && change.device !== undefined) throw new Error("A theme has the same name on every device. Leave device out, or use apply to show it there.");
  const { themes } = backend;
  const device = change.device === undefined ? undefined : pairedDevice(backend, change.device);
  const data = image == null ? image : await imageFor(backend, self, image);
  // Last before anything changes: still in a turn and not stopped, as for other shared changes. The user's
  // request is the decision.
  await backend.confirmSharedChange(self, "change_theme", change, signal, undefined, true);
  if (action === "delete") {
    themes.delete(id!);
    return { deleted: id, showing: describeChoice(backend, themes.state().shared) };
  }
  let choice = id!;
  let saved: Theme | undefined;
  if (action !== "apply") {
    const edit: ThemeEdit = { name, light, dark };
    saved = action === "create" ? themes.create(edit, data) : themes.update(id!, edit, data, device?.id);
    choice = saved.id;
  }
  // A new name alone is no wish to see it, or to end a device's own choice.
  if (renames) return { renamed: describeChoice(backend, choice), showing: describeChoice(backend, themes.state().shared) };
  themes.choose(choice, device ? { device: device.id } : { everywhere: true });
  return {
    showing: describeChoice(backend, choice),
    on: device?.name ?? "the computer and every paired device",
    ...(saved && { adjusted: adjusted(saved) }),
  };
}

export const themeTools = (define: DefineTool, userAsked: (what: string) => z.ZodOptional<z.ZodBoolean>) => ({
  get_themes: define({
    description: "The user's saved themes and colors, the built-in ones, and what the computer and each paired device show.",
    shape: {},
    readOnly: true,
    run: ({ backend, self }) => {
      backend.activeCaller(self);
      const { themes, shared } = backend.themes.state();
      return {
        showing: describeChoice(backend, shared),
        devices: backend.themes.devices().map(({ id, name, own }) => ({ id, name, showing: own === null ? "the same" : describeChoice(backend, own) })),
        builtIn: BUILT_IN_CHOICES,
        themes: themes.map(({ id, name, light, dark, image }) => ({ id, name, light, dark, ...(image && { image: `${image.width}×${image.height}` }) })),
      };
    },
  }),
  change_theme: define({
    description:
      "Make, change, show or delete a theme for Nimis when the user asks (userRequested). It applies at once and stays in Settings → Appearance. " +
      "Choose colors that suit the request, then tell the user what adjusted says changed: Nimis moves colors that would be hard to read, or to read text on (as a fill, as a button). Create a new theme unless the user means one they have.",
    shape: { ...themeChangeShape, userRequested: userAsked("Required.") },
    destructive: true,
    run: ({ backend, self, call }, { userRequested, ...change }) => changeTheme(backend, self, change, userRequested, call.signal),
  }),
});
