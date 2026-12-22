import { cpSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { MAX_THEME_IMAGE_BYTES } from "@shared/theme";
import { NO_PROJECT } from "@shared/types";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { readThemeImage } from "./localLink";
import { nimisMcp } from "./mcp";

// A real 1×1 PNG, and the same one claiming a size too big to show.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const HUGE = Buffer.from(PIXEL);
HUGE.writeUInt32BE(5000, 16);

const dark = { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d" };
const light = { background: "#f6efe2", text: "#3b2f22", accent: "#c2703d" };

async function setUp(permissionMode: "auto" | "plan" | "bypassPermissions" = "auto") {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  const { id: self } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode });
  await waitFor(() => t.statusOf(self) === "idle", "ready");
  const use = async (name: "get_themes" | "change_theme", input: Record<string, unknown> = {}) => {
    const result = await nimisMcp(t.backend, self).call(name, input);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const change = (input: Record<string, unknown>) => use("change_theme", { userRequested: true, ...input });
  await expect(change({ action: "apply", theme: "dark" })).rejects.toThrow(permissionMode === "plan" ? /plan mode/ : /during a turn/);
  const inTurn = vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  t.store.setSetting("remoteDevices", [{ id: "d1", name: "Phone" }, { id: "d2", name: "Tablet" }]);
  return { ...t, self, use, change, inTurn };
}

it("makes a theme from a prompt, shows it everywhere at once and says what it adjusted", async () => {
  const t = await setUp();
  t.backend.themes.choose("light", { device: "d1" });
  const made = await t.change({ action: "create", name: "Sand", light, dark });
  expect(made).toMatchObject({ showing: { name: "Sand" }, on: "the computer and every paired device" });
  expect(made.adjusted).toContainEqual(expect.objectContaining({ palette: "light", color: "accent as text", from: "#c2703d" }));
  expect(t.events).toContainEqual({ type: "themes-changed" });
  expect(t.backend.themes.state("d1")).toMatchObject({ shared: made.showing.id, own: null });
  expect(await t.use("get_themes")).toMatchObject({
    showing: { name: "Sand" }, builtIn: ["system", "light", "dark"], themes: [{ name: "Sand", light, dark }],
    devices: [{ id: "d1", name: "Phone", showing: "the same" }, { id: "d2", name: "Tablet", showing: "the same" }],
  });
});

it("never replaces a saved theme by its name, and changes only the one it names by id", async () => {
  const t = await setUp();
  const first = await t.change({ action: "create", name: "Ember", dark });
  const second = await t.change({ action: "create", name: "Ember", light });
  expect(second.showing.name).toBe("Ember 2");
  expect(t.backend.themes.must(first.showing.id)).toMatchObject({ name: "Ember", dark });
  // A new name alone shows it nowhere, and ends no device's own choice.
  t.backend.themes.choose("dark", { device: "d1" });
  expect(await t.change({ action: "update", theme: first.showing.id, name: "Glow" })).toEqual({ renamed: { id: first.showing.id, name: "Glow" }, showing: second.showing });
  expect(t.backend.themes.state("d1")).toMatchObject({ shared: second.showing.id, own: "dark", themes: [{ name: "Glow", dark }, { name: "Ember 2", light }] });
  const again = await t.change({ action: "update", theme: first.showing.id, dark: { ...dark, accent: "#00ff00" } });
  expect(again).toMatchObject({ showing: { name: "Glow" }, adjusted: expect.any(Array) });
  expect(t.backend.themes.state("d1")).toMatchObject({ shared: first.showing.id, own: null });
  // Nothing is adjusted by showing what's saved.
  expect(await t.change({ action: "apply", theme: second.showing.id })).toEqual({ showing: second.showing, on: "the computer and every paired device" });
  await expect(t.change({ action: "update", theme: "Ember 2", name: "x" })).rejects.toThrow("No saved theme");
  await expect(t.change({ action: "update", theme: first.showing.id })).rejects.toThrow("what to change");
  await t.change({ action: "apply", theme: "system" });
  expect(t.backend.themes.state().shared).toBe("system");
  await t.change({ action: "delete", theme: first.showing.id });
  expect(t.backend.themes.list().map((x) => x.name)).toEqual(["Ember 2"]);
});

it("changes one device by id or name when asked to", async () => {
  const t = await setUp();
  expect(await t.change({ action: "apply", theme: "dark", device: "phone" })).toMatchObject({ showing: "dark", on: "Phone" });
  expect(t.backend.themes.state("d1")).toMatchObject({ shared: "system", own: "dark" });
  expect(t.backend.themes.state("d2").own).toBeNull();
  await expect(t.change({ action: "create", name: "X", dark, device: "Watch" })).rejects.toThrow("There's Phone, Tablet");
  t.store.setSetting("remoteDevices", [{ id: "d1", name: "Phone" }, { id: "d3", name: "Phone" }]);
  await expect(t.change({ action: "apply", theme: "dark", device: "Phone" })).rejects.toThrow("Several");
  expect(t.backend.themes.list()).toEqual([]);
});

it("changes a theme for one device by saving a copy when others show it too", async () => {
  const t = await setUp();
  const { id } = (await t.change({ action: "create", name: "Ember", dark })).showing;
  const mine = await t.change({ action: "update", theme: id, dark: { ...dark, accent: "#00ff00" }, device: "Phone" });
  expect(mine).toMatchObject({ showing: { name: "Ember 2" }, on: "Phone" });
  expect(t.backend.themes.must(id)).toMatchObject({ name: "Ember", dark });
  expect(t.backend.themes.state("d1")).toMatchObject({ shared: id, own: mine.showing.id });
  // Now only the phone shows the copy, so it's changed in place.
  expect((await t.change({ action: "update", theme: mine.showing.id, name: "Mine", dark, device: "Phone" })).showing).toEqual({ id: mine.showing.id, name: "Mine" });
  // A new name is every device's, so it makes no copy.
  await expect(t.change({ action: "update", theme: id, name: "Glow", device: "Phone" })).rejects.toThrow("same name on every device");
  expect(t.backend.themes.list()).toHaveLength(2);
});

it("does nothing the user didn't ask for, and refuses what a theme can't hold", async () => {
  const t = await setUp();
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ action: "create", name: "X", dark, userRequested: undefined }, /userRequested/],
    [{ action: "create", name: "X", dark: { ...dark, background: "url(https://x.test/a.png)" } }, /rrggbb/],
    [{ action: "create", name: "X", dark: { ...dark, css: "x" } }, /css/],
    [{ action: "create", name: "X", dark, css: "body{}" }, /css/],
    [{ action: "create", name: "X" }, /palette/],
    [{ action: "create", dark }, /name/],
    [{ action: "create", name: "X", dark, theme: "light" }, /doesn't take theme/],
    [{ action: "apply", theme: "dark", name: "X" }, /doesn't take name/],
    [{ action: "delete", theme: "dark" }, /No saved theme/],
    [{ action: "apply" }, /Give theme/],
    [{ action: "create", name: "X", dark, image: "https://x.test/a.png" }, /not an address/],
  ];
  for (const [input, why] of refused) await expect(t.change(input), JSON.stringify(input)).rejects.toThrow(why);
  expect(t.backend.themes.state()).toEqual({ themes: [], shared: "system" });
  // Even in bypass mode, a theme changes only on request.
  const bypass = await setUp("bypassPermissions");
  await expect(bypass.use("change_theme", { action: "apply", theme: "dark" })).rejects.toThrow(/userRequested/);
  await setUp("plan");
});

it("takes an image from the project, by path, and only a safe one", async () => {
  const t = await setUp();
  const repo = realpathSync(t.repo);
  const file = (name: string, data: Buffer | string = PIXEL) => {
    const path = join(repo, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  const made = await t.change({ action: "create", name: "Pic", dark, image: file("bg.png") });
  const { image } = t.backend.themes.must(made.showing.id);
  expect(image).toMatchObject({ width: 1, height: 1 });
  expect(t.backend.themes.image(image!.file)).toBe(`data:image/png;base64,${PIXEL.toString("base64")}`);
  expect((await t.use("get_themes")).themes[0].image).toBe("1×1");
  // With an image behind them, colors are checked against what shows through too.
  const muted = { ...dark, mutedText: "#94816f" };
  const [plain, over] = [await t.change({ action: "create", name: "Plain", dark: muted }), await t.change({ action: "create", name: "Over", dark: muted, image: join(repo, "bg.png") })];
  expect(over.adjusted).not.toEqual(plain.adjusted);
  const outside = join(realpathSync(tempDir()), "outside.png");
  writeFileSync(outside, PIXEL);
  symlinkSync(join(repo, "bg.png"), join(repo, "link.png"));
  for (const [path, why] of [
    [file("a.svg", "<svg/>"), /Give a PNG/], [file("fake.png", "<svg/>"), /SVG/], [file("notes.txt"), /Give a PNG/], [file(".hidden/a.png"), /not hidden/],
    [join(repo, "link.png"), /linked/], [file("huge.png", HUGE), /5000×1/], [file("big.png", Buffer.concat([PIXEL, Buffer.alloc(9e6)])), /9\.0 MB/],
    [join(repo, "gone.png"), /find/], ["bg.png", /absolute/], [outside, /Put a copy/],
  ] as const) await expect(t.change({ action: "update", theme: made.showing.id, image: path }), path).rejects.toThrow(why);
  expect(t.backend.themes.must(made.showing.id).image).toEqual(image);
  await t.change({ action: "update", theme: made.showing.id, image: null });
  expect(t.backend.themes.must(made.showing.id)).not.toHaveProperty("image");
});

it("takes one from the home folder, or from the thread's own folder where that's hidden", async () => {
  const home = realpathSync(tempDir());
  vi.stubEnv("HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());
  const t = await setUp();
  writeFileSync(join(home, "bg.png"), PIXEL);
  const { id } = (await t.change({ action: "create", name: "Pic", dark, image: "~/bg.png" })).showing;
  t.inTurn.mockRestore();
  const assistant = await t.backend.createAssistant({ folder: join(home, ".nimis/assistant"), permissionMode: "auto" });
  const general = await t.backend.createThread({ projectId: NO_PROJECT, prompt: "hello", workspace: "local", permissionMode: "auto" });
  cpSync(t.repo, join(home, ".dotfiles"), { recursive: true });
  const project = await t.backend.addProject(join(home, ".dotfiles"));
  const hidden = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
  vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  for (const thread of [assistant, general, hidden]) {
    writeFileSync(join(thread.cwd, "small.png"), PIXEL);
    const input = { action: "update", theme: id, image: join(realpathSync(thread.cwd), "small.png"), userRequested: true };
    expect((await nimisMcp(t.backend, thread.id).call("change_theme", input)).isError, thread.cwd).toBeFalsy();
  }
  // Another thread's isn't its own.
  await expect(t.change({ action: "update", theme: id, image: join(home, ".nimis/assistant/small.png") })).rejects.toThrow("Put a copy");
});

it("opens a thread's own folder, hidden or in Library, for an image, and nothing around or hidden in it", async () => {
  const home = realpathSync(tempDir());
  const own = join(home, ".nimis/assistant");
  const library = join(home, "Library/Workspaces/a");
  const places = { home, worktrees: join(home, ".nimis/worktrees"), roots: () => [] };
  for (const path of [join(own, "a.png"), join(own, ".git/a.png"), join(home, ".nimis/a.png"), join(home, "Library/a.png"), join(library, "a.png")]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, PIXEL);
  }
  expect(await readThemeImage(join(own, "a.png"), { ...places, own })).toEqual(PIXEL);
  expect(await readThemeImage(join(library, "a.png"), { ...places, own: library })).toEqual(PIXEL);
  for (const [path, folder] of [[join(own, ".git/a.png"), own], [join(home, ".nimis/a.png"), own], [join(library, "a.png"), own], [join(home, "Library/a.png"), library], [join(home, "Library/a.png"), home], [join(home, "Library/a.png"), join(home, "..")]]) {
    await expect(readThemeImage(path, { ...places, own: folder }), path).rejects.toThrow("Put a copy");
  }
});

it("takes the newest image the user attached, and names its file when it must be scaled down", async () => {
  const t = await setUp();
  await expect(t.change({ action: "create", name: "Pic", dark, image: "attached" })).rejects.toThrow("hasn't attached");
  // The turn the change is made in is only pretended, so it can't hold these messages back.
  const attach = async (data: Buffer, name = "photo.png", mediaType = "image/png", before: Buffer[] = []) => {
    t.inTurn.mockRestore();
    await waitFor(() => t.statusOf(t.self) === "idle", "idle");
    const sent = () => t.backend.getEvents(t.self).filter((e) => e.event.kind === "user").length;
    const count = sent();
    t.backend.sendMessage(t.self, "use this", undefined, [...before, data].map((d) => ({ kind: "upload", name, mediaType, data: d.toString("base64") })));
    await waitFor(() => sent() > count && t.statusOf(t.self) === "idle", "sent");
    t.inTurn = vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  };
  await attach(PIXEL);
  const made = await t.change({ action: "create", name: "Pic", dark, image: "attached" });
  expect(t.backend.themes.must(made.showing.id).image).toMatchObject({ width: 1, height: 1 });
  // A fork's conversation has it too.
  const reply = t.backend.getEvents(t.self).findLast((e) => e.event.kind === "reply")!;
  const end = t.backend.getEvents(t.self).findLast((e) => e.event.kind === "turn-end")!;
  await waitFor(() => !!t.store.turnCommit(t.self, end.seq), "the reply's commit");
  t.inTurn.mockRestore();
  const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "carry on", workspace: "local", fork: { threadId: t.self, seq: reply.seq } });
  const shared = t.backend.attachedImage(t.self);
  expect(t.backend.attachedImage(fork.id)).toBe(shared);
  // The last of several in a message.
  await attach(HUGE, undefined, undefined, [PIXEL]);
  // One attached after the fork isn't in the fork's conversation.
  expect(t.backend.attachedImage(fork.id)).toBe(shared);
  await expect(t.change({ action: "create", name: "Pic", dark, image: "attached" })).rejects.toThrow(/5000×1.*The file is \/.*\.png\. Save a changed copy/);
  await attach(Buffer.concat([PIXEL, Buffer.alloc(MAX_THEME_IMAGE_BYTES)]));
  await expect(t.change({ action: "create", name: "Pic", dark, image: "attached" })).rejects.toThrow(/1\.5 MB.*The file is/);
  // A photo this big is kept as a file rather than an image.
  await attach(Buffer.concat([PIXEL, Buffer.alloc(4_500_000)]));
  await expect(t.change({ action: "create", name: "Pic", dark, image: "attached" })).rejects.toThrow(/4\.5 MB.*The file is/);
  // The newest one is meant even in a format that can't be used, rather than an older one that can.
  await attach(Buffer.from("....ftypheic"), "IMG_1.HEIC", "image/heic");
  await expect(t.change({ action: "create", name: "Pic", dark, image: "attached" })).rejects.toThrow(/still PNG.*The file is .*\.HEIC/i);
  expect(t.backend.themes.list()).toHaveLength(1);
}, 60_000); // Several messages one after another, slow on a busy machine.

it("changes nothing when the turn is stopped while the image is read", async () => {
  const t = await setUp();
  writeFileSync(join(t.repo, "bg.png"), PIXEL);
  const stop = new AbortController();
  const call = nimisMcp(t.backend, t.self).call("change_theme", { action: "create", name: "Pic", dark, image: join(realpathSync(t.repo), "bg.png"), userRequested: true }, { signal: stop.signal } as never);
  queueMicrotask(() => stop.abort());
  expect((await call).isError).toBe(true);
  expect(t.backend.themes.list()).toEqual([]);
});
