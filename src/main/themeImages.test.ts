import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { MAX_THEME_IMAGE_BYTES, MAX_THEME_IMAGE_SIDE, type ThemeState } from "@shared/theme";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeProject, tempDir } from "../test/helpers";
import { createHandlers } from "./api";
import { Store } from "./db";
import { MAX_THEMES, Themes } from "./themes";
import { checkThemeImage, ThemeImages } from "./themeImages";

const chunk = (type: string, data = Buffer.alloc(0)) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, data, Buffer.alloc(4)]);
};
function png(width = 40, height = 30, extra: Buffer[] = []): Buffer {
  const size = Buffer.alloc(13);
  size.writeUInt32BE(width);
  size.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", size), ...extra, chunk("IDAT", Buffer.from([1, 2, 3])), chunk("IEND")]);
}
/** A PNG of `bytes` bytes. */
const padded = (bytes: number) => Buffer.concat([png(), Buffer.alloc(bytes - png().length)]);
function jpeg(width = 40, height = 30): Buffer {
  const frame = Buffer.from([0xff, 0xc2, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  // An EXIF segment whose thumbnail has a frame of its own, a table and padding come first.
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 13]), Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 0])]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), exif, Buffer.from([0xff, 0xc4, 0, 3, 0, 0xff]), frame, Buffer.from([1, 2, 3, 4, 0xff, 0xd9])]);
}
function webp(kind: "VP8X" | "VP8 " | "VP8L", animated = false): Buffer {
  const data = Buffer.alloc(40);
  data.write("RIFF", 0, "latin1");
  data.writeUInt32LE(32, 4);
  data.write(`WEBP${kind}`, 8, "latin1");
  if (kind === "VP8X") {
    data[20] = animated ? 2 : 0;
    data.writeUIntLE(39, 24, 3);
    data.writeUIntLE(29, 27, 3);
  } else if (kind === "VP8 ") {
    data.writeUInt16LE(40, 26);
    data.writeUInt16LE(30, 28);
  } else data.writeUInt32LE(39 | (29 << 14), 21);
  return data;
}

describe("checkThemeImage", () => {
  it.each([["PNG", png()], ["JPEG", jpeg()], ["WebP", webp("VP8 ")], ["lossless WebP", webp("VP8L")], ["extended WebP", webp("VP8X")]])("reads the size of a %s", (_, data) => {
    expect(checkThemeImage(data)).toMatchObject({ width: 40, height: 30 });
  });

  it.each([
    ["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), /SVG.*export a PNG/],
    ["a GIF", Buffer.from("GIF89a".padEnd(40, "x")), /GIF/],
    ["a web page", Buffer.from("<!doctype html>"), /still PNG, JPEG or WebP/],
    ["nothing", Buffer.alloc(0), /still PNG/],
    ["an animated PNG", png(40, 30, [chunk("acTL", Buffer.alloc(8))]), /animated/],
    ["an animated WebP", webp("VP8X", true), /animated/],
    ["a cut-off PNG", png().subarray(0, 30), /damaged/],
    ["a PNG without its end", png().subarray(0, -12), /damaged/],
    ["a cut-off JPEG", jpeg().subarray(0, 12), /damaged/],
    ["a JPEG without its end", jpeg().subarray(0, -2), /damaged/],
    ["a cut-off WebP", webp("VP8 ").subarray(0, 32), /damaged/],
    ["a PNG with no size", png(0, 30), /damaged/],
    ["one with too many pixels", png(60000, 60000), /60000×60000.*2560/],
    ["one a pixel too wide", png(MAX_THEME_IMAGE_SIDE + 1, 30), /2561×30.*2560/],
    ["one a pixel too tall", png(40, MAX_THEME_IMAGE_SIDE + 1), /40×2561.*2560/],
    ["one a byte too big", padded(MAX_THEME_IMAGE_BYTES + 1), /1\.5 MB/],
  ])("refuses %s, saying what to do", (_, data, why) => {
    expect(() => checkThemeImage(data)).toThrow(why);
  });

  it("takes one as large as it says it does", () => {
    expect(checkThemeImage(png(MAX_THEME_IMAGE_SIDE, MAX_THEME_IMAGE_SIDE))).toMatchObject({ width: 2560, height: 2560 });
    expect(checkThemeImage(padded(MAX_THEME_IMAGE_BYTES))).toMatchObject({ width: 40, height: 30 });
  });
});

function fixture() {
  const dir = tempDir();
  const folder = join(dir, "theme-images");
  const store = new Store(join(dir, "nimis.db"));
  const make = () => new Themes(store, () => {}, new ThemeImages(folder));
  return { store, folder, make, themes: make(), files: () => (existsSync(folder) ? readdirSync(folder) : []) };
}
const dark = { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d" };

it("keeps an image for as long as a theme uses it", () => {
  const { themes, files } = fixture();
  const image = png();
  const a = themes.create({ name: "A", dark }, image);
  const b = themes.create({ name: "B", dark }, image);
  expect(a.image).toEqual({ file: `${createHash("sha256").update(image).digest("hex")}.png`, width: 40, height: 30 });
  expect(files()).toEqual([a.image!.file]);
  expect(themes.image(a.image!.file)).toBe(`data:image/png;base64,${image.toString("base64")}`);
  themes.delete(a.id);
  expect(files()).toHaveLength(1);
  // Changing colors keeps it; another image replaces it.
  expect(themes.update(b.id, { dark: { ...dark, accent: "#00ff00" } }).image).toEqual(b.image);
  const next = themes.update(b.id, {}, jpeg());
  expect(files()).toEqual([next.image!.file]);
  expect(themes.setImage(b.id, null)).not.toHaveProperty("image");
  expect(files()).toEqual([]);
});

it("makes a new theme when a built-in gets an image", () => {
  const { themes } = fixture();
  expect(themes.setImage("system", png())).toMatchObject({ name: "My background", light: {}, dark: {} });
  const night = themes.setImage("dark", png());
  expect(night.name).toBe("My background 2");
  expect(night).not.toHaveProperty("light");
  expect(themes.state().shared).toBe(night.id);
  expect(() => themes.setImage("light", null)).toThrow("no image");
});

it("changes the image for one device alone when others show its theme too", () => {
  const { store, themes } = fixture();
  store.setSetting("remoteDevices", [{ id: "phone", name: "Phone" }, { id: "tablet", name: "Tablet" }]);
  const { id, image } = themes.create({ name: "A", dark }, png());
  themes.choose(id, { device: "phone" });
  // Only the phone shows it, so it's changed in place.
  expect(themes.setImage(id, jpeg(), "phone").id).toBe(id);
  for (const elsewhere of [{ device: "tablet" }, {}]) {
    themes.choose(id, { device: "phone" });
    themes.choose(id, elsewhere);
    themes.setImage(id, png());
    const copy = themes.setImage(id, null, "phone");
    expect(copy).toMatchObject({ name: expect.stringMatching(/^A \d$/), dark });
    expect([copy.id === id, "image" in copy, themes.must(id).image]).toEqual([false, false, image]);
    // The copy is the phone's now, and only the phone's.
    expect([themes.state("phone").own, themes.state().shared === copy.id]).toEqual([copy.id, false]);
    // Its colors too, and the copy keeps the image.
    expect(themes.update(id, { name: "Mine", dark: { ...dark, accent: "#00ff00" } }, undefined, "phone")).toMatchObject({ name: expect.stringMatching(/^Mine/), dark: { accent: "#00ff00" }, image });
    expect(themes.must(id)).toMatchObject({ name: "A", dark });
    themes.choose("light");
    themes.choose(null, { device: "tablet" });
  }
  // One made from a built-in is the phone's alone too.
  themes.choose("dark", { device: "phone" });
  const { shared } = themes.state(), mine = themes.setImage("dark", png(), "phone");
  expect(themes.state("phone")).toMatchObject({ shared, own: mine.id });
  // A phone that follows the shared theme changes it for all, as picking one there does.
  themes.choose(id);
  themes.choose(null, { device: "phone" });
  expect(themes.setImage(id, null, "phone").id).toBe(id);
});

it("makes no copy for a device when there's no room for one", () => {
  const { store, themes, files } = fixture();
  store.setSetting("remoteDevices", [{ id: "phone", name: "Phone" }]);
  const { id } = themes.create({ name: "A", dark });
  for (let i = 1; i < MAX_THEMES; i++) themes.create({ name: `T${i}`, dark });
  themes.choose(id);
  themes.choose(id, { device: "phone" });
  expect(() => themes.setImage(id, png(), "phone")).toThrow(`up to ${MAX_THEMES}`);
  expect([themes.list().length, themes.state("phone").own, files()]).toEqual([MAX_THEMES, id, []]);
  // Changing it for everyone needs no more room.
  expect(themes.setImage(id, png()).id).toBe(id);
});

it("takes and gives images through nimis's calls", async () => {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  const calls = createHandlers(t.backend, { pickDirectory: async () => null, openPath: async () => {}, launch: async () => {}, speech: new FakeSpeech(() => {}) }) as unknown as {
    setThemeImage(choice: string, data: string | null, device?: string): ThemeState; themeImage(file: string): string | null;
  };
  const base64 = png().toString("base64");
  const id = calls.setThemeImage("dark", base64).shared;
  expect(calls.themeImage(t.backend.themes.must(id).image!.file)).toBe(`data:image/png;base64,${base64}`);
  expect(calls.setThemeImage(id, null)).toMatchObject({ shared: id, themes: [{ id }] });
  expect(t.backend.themes.must(id)).not.toHaveProperty("image");
  // A phone's own changes alone.
  t.store.setSetting("remoteDevices", [{ id: "phone", name: "Phone" }]);
  t.backend.themes.choose(id, { device: "phone" });
  const { shared, own, themes } = calls.setThemeImage(id, base64, "phone");
  expect([shared, own === id, themes.map((x) => "image" in x)]).toEqual([id, false, [false, true]]);
});

it("saves nothing when the image or the theme is refused", () => {
  const { themes, files } = fixture();
  expect(() => themes.create({ name: "A", dark }, Buffer.from("<svg/>"))).toThrow("SVG");
  expect(() => themes.create({ name: "A" }, png())).toThrow("palette");
  expect([themes.list(), files()]).toEqual([[], []]);
});

it("clears what a crash left, and reads nothing outside its folder", () => {
  const { themes, make, files, folder } = fixture();
  const { image } = themes.create({ name: "A", dark }, png());
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${"0".repeat(64)}.png`), "left over");
  writeFileSync(join(folder, `.${"1".repeat(64)}.png.partial`), "half");
  make();
  expect(files()).toEqual([image!.file]);
  for (const name of ["../nimis.db", "/etc/hosts", `${"0".repeat(64)}.png`, "", null, {}]) expect(themes.image(name)).toBeNull();
});
