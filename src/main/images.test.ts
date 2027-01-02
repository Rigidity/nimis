import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ full: false }));

// While the disk is full, the bytes that fitted stay in the file, as with a real one.
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const writeFileSync = (path: string, data: string | Buffer) => {
    if (!disk.full) return real.writeFileSync(path, data);
    real.writeFileSync(path, data.slice(0, data.length / 2));
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  return { ...real, writeFileSync };
});
// The setup file already loaded it with the real fs.
vi.resetModules();
const { ImageFiles } = await import("./images");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
const dirs: string[] = [];
const files = () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-images-"));
  dirs.push(dir);
  return { dir, images: new ImageFiles(dir) };
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ImageFiles", () => {
  it("saves an image once per thread and reads it back as a data: URL", () => {
    const { dir, images } = files();
    const name = images.save("thread-1", "image/png", PNG)!;
    expect(name).toMatch(/^[0-9a-f]{64}\.png$/);
    expect(images.save("thread-1", "image/png", PNG)).toBe(name);
    expect(readdirSync(join(dir, "thread-1"))).toEqual([name]);
    expect(images.read("thread-1", name)).toBe(`data:image/png;base64,${PNG}`);
    // Another thread's images are its own.
    expect(images.read("thread-2", name)).toBeNull();
  });

  it("never keeps a file or picture cut short by a full disk, and replaces one an earlier Nimis kept", () => {
    const { dir, images } = files();
    const data = Buffer.from("line of a log file\n".repeat(200));
    disk.full = true;
    expect(() => images.saveFile("thread-1", "build.log", data)).toThrow(/ENOSPC/);
    disk.full = false;
    const path = images.saveFile("thread-1", "build.log", data);
    expect(readFileSync(path)).toEqual(data);
    expect(readdirSync(join(path, ".."))).toEqual(["build.log"]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    disk.full = true;
    expect(images.save("thread-1", "image/png", PNG)).toBeNull();
    disk.full = false;
    warn.mockRestore();
    const name = images.save("thread-1", "image/png", PNG)!;
    expect(images.readBase64("thread-1", name)?.data).toBe(PNG);
    expect(readdirSync(join(dir, "thread-1")).sort()).toEqual([name, "files"].sort());

    writeFileSync(path, data.subarray(0, 100));
    writeFileSync(join(dir, "thread-1", name), "cut");
    expect(readFileSync(images.saveFile("thread-1", "build.log", data))).toEqual(data);
    expect(images.readBase64("thread-1", images.save("thread-1", "image/png", PNG)!)?.data).toBe(PNG);
  });

  it("refuses formats the timeline doesn't show, and names or threads that could reach outside its folder", () => {
    const { dir, images } = files();
    expect(images.save("thread-1", "image/svg+xml", "PHN2Zz4=")).toBeNull();
    expect(images.save("thread-1", "image/png", "")).toBeNull();
    expect(images.save("../x", "image/png", PNG)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    const name = images.save("thread-1", "image/png", PNG)!;
    expect(images.read("thread-1", `../thread-1/${name}`)).toBeNull();
    expect(images.read("..", `thread-1/${name}`)).toBeNull();
    expect(images.read("thread-1", "nimis.db")).toBeNull();
    // A thread id of ".." would reach the folder above, where the database lives.
    const inside = join(dir, "images");
    const outside = new ImageFiles(inside);
    writeFileSync(join(dir, name), "not an image the thread saved");
    expect(outside.read("..", name)).toBeNull();
    mkdirSync(inside);
    outside.removeThread("..");
    outside.removeThread(".");
    expect(existsSync(join(dir, name))).toBe(true);
    expect(existsSync(inside)).toBe(true);
  });

  it("keeps whose files an image came from beside it, until either goes", () => {
    const { dir, images } = files();
    const name = images.save("thread-1", "image/png", PNG)!;
    images.saveOrigin("thread-1", name, ["a"]);
    images.saveOrigin("thread-1", name, ["b", "a"]);
    expect(images.origin("thread-1", name)).toEqual(["a", "b"]);
    images.shareImages("thread-1", "thread-2", [name, "0".repeat(64) + ".png"]);
    expect(images.origin("thread-2", name)).toEqual(["a", "b"]);
    // One it had already stays its own.
    images.save("thread-3", "image/png", PNG);
    images.shareImages("thread-1", "thread-3", [name], ["c"]);
    expect(images.origin("thread-3", name)).toEqual([]);
    images.saveOrigin("thread-2", name, []);
    expect(images.origin("thread-2", name)).toEqual([]);
    images.remove("thread-1", name);
    expect(readdirSync(join(dir, "thread-1"))).toEqual([]);
  });

  it("knows a path as one of a thread's images or files", () => {
    const { dir, images } = files();
    const image = images.path("thread-1", images.save("thread-1", "image/png", PNG)!)!;
    const file = images.saveFile("thread-1", "a.png", Buffer.from("a"));
    for (const path of [image, file]) expect(realpathSync(images.kept(realpathSync(path))!.path)).toBe(realpathSync(path));
    expect(images.kept(realpathSync(file))!.threadId).toBe("thread-1");
    // The same ending elsewhere, one that's missing, and one of no thread's.
    const other = join(dir, "other", "thread-1");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, basename(image)), "b");
    for (const path of [join(other, basename(image)), join(dir, "thread-2", basename(image)), dir]) expect(images.kept(path), path).toBeNull();
  });

  it("deletes a thread's images and leaves the others", () => {
    const { dir, images } = files();
    images.save("thread-1", "image/png", PNG);
    images.save("thread-2", "image/png", PNG);
    images.removeThread("thread-1");
    expect(existsSync(join(dir, "thread-1"))).toBe(false);
    expect(existsSync(join(dir, "thread-2"))).toBe(true);
    images.removeThread("thread-1"); // Already gone: no error.
  });
});
