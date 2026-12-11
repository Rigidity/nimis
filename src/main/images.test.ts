import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ImageFiles } from "./images";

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
