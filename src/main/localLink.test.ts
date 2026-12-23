import { chmod, link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardsTellCaseApart, tempDir } from "../test/helpers";
import { externalLinkAllowed, followedLink, localLinkSender, previewLocalFile, previewLocalImage, readThemeImage, revealLocalLink, systemTempFolder, viewLocalLink } from "./localLink";
import { PREVIEW_BYTES } from "@shared/textPreview";

describe("Mac local links", () => {
  let dir: string;
  const actions = { preview: vi.fn(), reveal: vi.fn() };
  const view = (file: string) => viewLocalLink(pathToFileURL(join(dir, file)).href, actions);

  beforeEach(() => {
    vi.clearAllMocks();
    dir = tempDir();
  });

  it("allows only the Mac desktop main frame", () => {
    const contents = { mainFrame: {} };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    expect(localLinkSender("darwin", contents, event)).toBe(true);
    expect(localLinkSender("linux", contents, event)).toBe(false);
    expect(localLinkSender("darwin", contents, { ...event, sender: {} })).toBe(false);
    expect(localLinkSender("darwin", contents, { ...event, senderFrame: {} })).toBe(false);
    expect(localLinkSender("darwin", contents, { ...event, senderFrame: null })).toBe(false);
  });

  it("shows items in the file manager only from the Linux desktop main frame", () => {
    const contents = { mainFrame: {} };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    expect(localLinkSender("linux", contents, event, "linux")).toBe(true);
    expect(localLinkSender("darwin", contents, event, "linux")).toBe(false);
    expect(localLinkSender("linux", contents, { ...event, sender: {} }, "linux")).toBe(false);
    expect(localLinkSender("linux", contents, { ...event, senderFrame: {} }, "linux")).toBe(false);
  });

  it("selects readable files and folders on Linux with their literal paths, and nothing else", async () => {
    const reveal = vi.fn();
    const show = (file: string) => revealLocalLink(pathToFileURL(join(dir, file)).href, reveal);
    await mkdir(join(dir, "Full-10"));
    const file = "résumé #1? %20 + $(echo).pdf";
    await writeFile(join(dir, file), "fixture");
    await show("Full-10/");
    expect(reveal).toHaveBeenLastCalledWith(join(dir, "Full-10"));
    await show(file);
    expect(reveal).toHaveBeenLastCalledWith(join(dir, file));
    reveal.mockClear();
    await symlink(join(dir, file), join(dir, "alias"));
    await symlink(join(dir, "gone"), join(dir, "dangling"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    for (const other of ["alias", "dangling", "pipe"]) await expect(show(other)).rejects.toThrow("Only files and folders");
    await expect(show("missing.pdf")).rejects.toThrow("Can't find");
    if (process.getuid?.() !== 0) {
      await chmod(join(dir, file), 0o000);
      await expect(show(file)).rejects.toThrow("permission");
    }
    for (const input of [null, "https://example.org", "file://host/share", "file:///", "file:///a/../b"]) {
      await expect(revealLocalLink(input, reveal)).rejects.toThrow("Invalid local link");
    }
    expect(reveal).not.toHaveBeenCalled();
  });

  it("keeps normal URLs working and never forwards files or arbitrary schemes to the OS", () => {
    for (const url of ["https://example.org", "http://localhost", "mailto:test@example.org", "tel:123", "irc://example.org", "ircs://example.org", "xmpp:test@example.org"]) {
      expect(externalLinkAllowed(url)).toBe(true);
    }
    for (const url of ["file:///tmp/file.jpg", "FILE:///tmp/app", "custom:app", "javascript:alert()", "data:text/plain,hello"]) {
      expect(externalLinkAllowed(url)).toBe(false);
    }
  });

  it("routes images to Quick Look and folders to Finder with literal paths", async () => {
    for (const file of ["Overview.jpg", "résumé #1? %20 + $(echo).PNG"]) {
      await writeFile(join(dir, file), "fixture");
      await view(file);
      expect(actions.preview).toHaveBeenLastCalledWith(join(dir, file));
    }
    await mkdir(join(dir, "Full-10"));
    await view("Full-10/");
    expect(actions.reveal).toHaveBeenCalledWith(join(dir, "Full-10"));
    expect(actions.preview).toHaveBeenCalledTimes(2);
  });

  it("refuses missing files, symlinks, apps, executables and unsupported formats", async () => {
    await mkdir(join(dir, "Demo.app"));
    for (const file of ["run.command", "run.jpg", "script.svg", "private.txt"]) await writeFile(join(dir, file), "fixture");
    await chmod(join(dir, "run.jpg"), 0o755);
    await symlink(join(dir, "private.txt"), join(dir, "alias.jpg"));
    await symlink(dir, join(dir, "alias"));
    for (const file of ["missing.jpg", "Demo.app", "run.command", "run.jpg", "script.svg", "private.txt", "alias.jpg", "alias/"]) {
      await expect(view(file)).rejects.toThrow();
    }
    expect(actions.preview).not.toHaveBeenCalled();
    expect(actions.reveal).not.toHaveBeenCalled();
  });

  it("rejects malformed and nonlocal IPC arguments", async () => {
    for (const input of [null, {}, "https://example.org", "file://host/share", "file:////server", "file:relative", "file:///a%00.jpg",
      "file:///bad%", "file:///a?query", "file:///a#fragment", "file:///%2fhost", "file:///%5Cserver", "file:///%2e./file", "file:///a%0A.jpg"]) {
      await expect(viewLocalLink(input, actions)).rejects.toThrow("Invalid local link");
    }
  });
});

describe("previewing linked local text files", () => {
  let home: string;
  let project: string;
  const url = (path: string) => pathToFileURL(path).href;
  const preview = (path: string, roots: string[] = [], worktrees = join(home, ".nimis", "worktrees")) => previewLocalFile(url(path), { home, worktrees, roots: () => roots });

  beforeEach(async () => {
    // Real paths, since the temporary folder sits behind a symlink on macOS.
    home = await realpath(tempDir());
    project = await realpath(tempDir());
    await mkdir(join(home, "Documents", "drafts"), { recursive: true });
  });

  it("reads Markdown, JSON, logs and source under the home folder and the given roots", async () => {
    const files = ["Documents/drafts/README.md", "Documents/data.json", "Documents/run.log", "Documents/main.rs", "Documents/drafts/résumé #1.txt"];
    for (const file of files) {
      await writeFile(join(home, file), `contents of ${file}`);
      await expect(preview(join(home, file))).resolves.toEqual({ text: `contents of ${file}`, truncated: false });
    }
    // A worktree under a hidden folder of the home opens through its own root.
    const worktree = join(home, ".nimis", "worktrees", "app", "feature");
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, "notes.md"), "notes");
    await expect(preview(join(worktree, "notes.md"), [], join(home, "elsewhere"))).rejects.toThrow("can't be previewed");
    await expect(preview(join(worktree, "notes.md"))).resolves.toMatchObject({ text: "notes" });
    // A project in a hidden folder of the home doesn't open what's in it.
    await mkdir(join(home, ".config", "gh"), { recursive: true });
    await writeFile(join(home, ".config", "gh", "hosts.yml"), "oauth_token: x");
    await expect(preview(join(home, ".config", "gh", "hosts.yml"), [join(home, ".config")])).rejects.toThrow("can't be previewed");
    await writeFile(join(project, "plan.md"), "plan");
    await expect(preview(join(project, "plan.md"))).rejects.toThrow("can't be previewed");
    await expect(preview(join(project, "plan.md"), [project])).resolves.toMatchObject({ text: "plan" });
  });

  it("keeps the size limit", async () => {
    await writeFile(join(home, "big.log"), "x".repeat(PREVIEW_BYTES * 3));
    const result = await preview(join(home, "big.log"));
    expect(result.truncated).toBe(true);
    expect(result.text).toHaveLength(PREVIEW_BYTES);
  });

  it("refuses hidden, secret-looking, executable, binary, linked and Library files", async () => {
    const worktree = join(project, "wt");
    await mkdir(join(home, ".ssh"));
    await mkdir(join(home, "Library", "Application Support"), { recursive: true });
    await mkdir(join(worktree, ".git"), { recursive: true });
    const refused = [
      join(home, ".ssh", "config.txt"),
      join(home, ".notes.md"),
      join(home, "Library", "Application Support", "notes.md"),
      join(home, "Documents", "credentials.json"),
      join(home, "Documents", "my-passwords.txt"),
      join(home, "Documents", "github-token.txt"),
      join(home, "Documents", "secrets.yaml"),
      join(home, "Documents", "id_rsa"),
      join(home, "Documents", "server.pem"),
      join(home, "Documents", "prod.env"),
      join(home, "Documents", "notes.pdf"),
      join(worktree, ".env"),
      join(worktree, ".git", "config.txt"),
    ];
    for (const file of refused) await writeFile(file, "SECRET=1");
    await writeFile(join(home, "Documents", "run.sh"), "echo hi");
    await chmod(join(home, "Documents", "run.sh"), 0o755);
    refused.push(join(home, "Documents", "run.sh"));
    // Symlinks, at the end or along the way, even to readable files.
    await writeFile(join(home, "Documents", "plain.txt"), "plain");
    await symlink(join(home, "Documents", "plain.txt"), join(home, "Documents", "alias.txt"));
    await symlink(join(home, ".ssh"), join(home, "Documents", "ssh"));
    await symlink(join(home, "Documents"), join(home, "Docs"));
    refused.push(join(home, "Documents", "alias.txt"), join(home, "Documents", "ssh", "config.txt"), join(home, "Docs", "plain.txt"));
    // A hard link can give a secret file an innocent name.
    await writeFile(join(home, ".ssh", "id_ed25519"), "KEY");
    await link(join(home, ".ssh", "id_ed25519"), join(home, "Documents", "innocent.txt"));
    refused.push(join(home, "Documents", "innocent.txt"));
    // Outside every root.
    await writeFile(join(project, "outside.md"), "outside");
    refused.push(join(project, "outside.md"));
    for (const file of refused) await expect(preview(file, [worktree]), file).rejects.toThrow("can't be previewed");
    await expect(preview(join(home, "Documents", "plain.txt"))).resolves.toMatchObject({ text: "plain" });
  });

  it("accepts the filesystem's own spelling of a name, and checks the real one", async () => {
    await writeFile(join(home, "Documents", "README.md"), "readme");
    await writeFile(join(home, "Documents", "Café.md"), "café");
    const caseInsensitive = (await realpath(join(home, "Documents", "readme.md")).catch(() => null)) !== null;
    if (caseInsensitive) await expect(preview(join(home, "Documents", "readme.md"))).resolves.toMatchObject({ text: "readme" });
    // macOS also takes the decomposed spelling for the composed name; Linux filesystems don't.
    const normalizing = (await realpath(join(home, "Documents", "Cafe\u0301.md")).catch(() => null)) !== null;
    if (normalizing) await expect(preview(join(home, "Documents", "Cafe\u0301.md"))).resolves.toMatchObject({ text: "café" });
    // Spelled with the Kelvin sign, a secret name slips past the name check; its real name doesn't.
    await writeFile(join(home, "Documents", "kubeconfig.yaml"), "token: x");
    if (caseInsensitive) await expect(preview(join(home, "Documents", "\u212Aubeconfig.yaml"))).rejects.toThrow("can't be previewed");
  });

  it("tells a symlink from another spelling: on Linux, even one that differs only in case", () => {
    expect(followedLink("/home/u/Notes.md", "/home/u/notes.md", "linux")).toBe(true);
    expect(followedLink("/home/u/Cafe\u0301.md", "/home/u/caf\u00e9.md", "linux")).toBe(true);
    expect(followedLink("/home/u/notes.md", "/home/u/notes.md", "linux")).toBe(false);
    expect(followedLink("/Users/u/Notes.md", "/Users/u/notes.md", "darwin")).toBe(false);
    expect(followedLink("/Users/u/alias.md", "/Users/u/notes.md", "darwin")).toBe(true);
  });

  it.runIf(guardsTellCaseApart)("refuses a symlink that differs only in case from its target", async () => {
    await writeFile(join(home, "Documents", "notes.md"), "notes");
    await symlink(join(home, "Documents", "notes.md"), join(home, "Documents", "Notes.md"));
    await expect(preview(join(home, "Documents", "Notes.md"))).rejects.toThrow("can't be previewed");
    await expect(preview(join(home, "Documents", "notes.md"))).resolves.toMatchObject({ text: "notes" });
  });

  it("refuses folders, pipes, binary files and missing files", async () => {
    await mkdir(join(home, "folder.md"));
    execFileSync("mkfifo", [join(home, "pipe.txt")]);
    await writeFile(join(home, "image.json"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
    await expect(preview(join(home, "folder.md"))).rejects.toThrow("This is a folder");
    await expect(preview(join(home, "pipe.txt"))).rejects.toThrow("can't be previewed");
    await expect(preview(join(home, "image.json"))).rejects.toThrow("isn't UTF-8 text");
    await expect(preview(join(home, "missing.md"))).rejects.toThrow("Can't find");
    for (const input of [null, "https://example.org/a.md", "file://host/a.md", "file:///a/../b.md", "file:///a.md?x"]) {
      await expect(previewLocalFile(input, { home, worktrees: home, roots: () => [] })).rejects.toThrow("Invalid local link");
    }
  });
});

describe("local chat image access", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const shown = `data:image/png;base64,${png.toString("base64")}`;
  const problems = {
    missing: "The file is missing or can't be read. Temporary files are deleted after a while.",
    type: "It isn't a PNG, JPEG, GIF or WebP image.",
    size: "It's larger than 8 MB.",
    folder: "Nimis doesn't show images from there, only from your home folder, projects and temporary folders, and never hidden ones.",
    file: "Nimis doesn't show linked, executable or special files.",
    owner: "The file belongs to another user of this computer.",
  };
  afterEach(() => void vi.restoreAllMocks());

  it("checks image signatures and reads bytes only in the home, worktrees and projects, relative to the given thread", async () => {
    const home = await realpath(tempDir());
    const project = await realpath(tempDir());
    const worktrees = join(home, ".nimis", "worktrees");
    const cwd = join(worktrees, "test");
    const places = { home, worktrees, roots: vi.fn(() => [project]), own: cwd };
    await mkdir(cwd, { recursive: true });
    for (const [folder, sources] of [
      [home, ["~/a%20b.png", pathToFileURL(join(home, "a b.png")).href]],
      [cwd, ["a%20b.png", "./a%20b.png"]],
      [project, [join(project, "a b.png")]],
    ] as const) {
      const bytes = Buffer.concat([png, Buffer.from(folder)]);
      await writeFile(join(folder, "a b.png"), bytes);
      for (const src of sources) {
        await expect(previewLocalImage(src, places), src).resolves.toBe(`data:image/png;base64,${bytes.toString("base64")}`);
      }
    }
    expect(places.roots).toHaveBeenCalledTimes(1);
    await expect(previewLocalImage("a%20b.png", { ...places, own: undefined })).rejects.toThrow(problems.missing);
    await expect(previewLocalImage(join(project, "a b.png"), { ...places, roots: () => [] })).rejects.toThrow(problems.folder);
  });

  it("refuses traversal, hidden paths, Library, hard links, symlinks, executables, pipes, disguised text and oversized files, saying why", async () => {
    const home = await realpath(tempDir());
    const hidden = join(home, ".config");
    const library = join(home, "Library");
    const worktrees = join(home, ".nimis", "worktrees");
    const cwd = join(home, "project");
    for (const folder of [hidden, library, cwd, worktrees]) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "a.png"), png);
    }
    const places = { home, worktrees, roots: () => [hidden, library, cwd], own: cwd };
    await writeFile(join(home, ".hidden.png"), png);
    await writeFile(join(home, "run.png"), png, { mode: 0o755 });
    await writeFile(join(home, "fake.png"), "<svg></svg>");
    await writeFile(join(home, "large.png"), Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]));
    await link(join(hidden, "a.png"), join(home, "hard.png"));
    await symlink(join(cwd, "a.png"), join(home, "alias.png"));
    await symlink(cwd, join(home, "alias"));
    execFileSync("mkfifo", [join(home, "pipe.png")]);
    await mkdir(join(home, "folder.png"));
    await writeFile(join(home, "a.svg"), "<svg></svg>");
    for (const [why, sources] of Object.entries({
      folder: ["../project/a.png", "~/project/%2e./project/a.png", "~/.hidden.png", "~/.config/a.png", "~/Library/a.png"],
      file: ["~/hard.png", "~/alias.png", "~/alias/a.png", "~/run.png", "~/pipe.png", "~/folder.png"],
      type: ["~/fake.png", "~/a.svg"],
      size: ["~/large.png"],
      missing: ["~/missing.png"],
    })) {
      // Exactly this text: no path, and nothing the filesystem said.
      for (const src of sources) await expect(previewLocalImage(src, places), src).rejects.toThrow(new Error(problems[why as keyof typeof problems]));
    }
  });

  /** A home, and beside it a temporary folder as the system gives it (behind the system's own link on macOS). */
  async function temporary() {
    const temp = tempDir();
    const home = await realpath(tempDir());
    return { temp, home, places: { home, worktrees: join(home, ".nimis", "worktrees"), roots: (): string[] => [], temp: [temp] } };
  }

  it("shows the user's own images in the temporary folders, through the system's link to them or not", async () => {
    const { temp, places } = await temporary();
    await mkdir(join(temp, "shots"));
    for (const file of ["a b.png", "shots/a.png"]) {
      await writeFile(join(temp, file), png);
      for (const path of [join(temp, file), join(await realpath(temp), file)]) {
        await expect(previewLocalImage(pathToFileURL(path).href, places), path).resolves.toBe(shown);
      }
      await expect(previewLocalImage(pathToFileURL(join(temp, file)).href, { ...places, temp: [] })).rejects.toThrow();
    }
    // A thread working in one.
    await expect(previewLocalImage("a.png", { ...places, own: join(temp, "shots") })).resolves.toBe(shown);
  });

  it("refuses anything else in the temporary folders, saying why", async () => {
    const { temp, home, places } = await temporary();
    const at = (file: string) => join(temp, file);
    for (const folder of [".hidden", "shots", "folder.png"]) await mkdir(at(folder));
    for (const file of ["a.png", ".a.png", ".hidden/a.png", "shots/a.png", "one.png"]) await writeFile(at(file), png);
    await writeFile(join(home, "private.png"), png);
    await link(at("one.png"), at("two.png"));
    await symlink(at("a.png"), at("alias.png"));
    await symlink(join(home, "private.png"), at("outside.png"));
    await symlink(at("shots"), at("linked"));
    await writeFile(at("run.png"), png, { mode: 0o755 });
    await writeFile(at("fake.png"), "not an image");
    await writeFile(at("a.txt"), png);
    await writeFile(at("large.png"), Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]));
    execFileSync("mkfifo", [at("pipe.png")]);
    for (const [why, files] of Object.entries({
      folder: [".a.png", ".hidden/a.png"],
      file: ["one.png", "two.png", "alias.png", "outside.png", "linked/a.png", "run.png", "pipe.png", "folder.png"],
      type: ["fake.png", "a.txt"],
      size: ["large.png"],
      missing: ["gone.png"],
    })) {
      for (const file of files) await expect(previewLocalImage(at(file), places), file).rejects.toThrow(new Error(problems[why as keyof typeof problems]));
    }
    await expect(previewLocalImage(at("a.png"), places)).resolves.toBe(shown);
  });

  it("refuses another user's file in a temporary folder, though not in a project there", async () => {
    const { temp, places } = await temporary();
    const file = join(temp, "a.png");
    await writeFile(file, png);
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    await expect(previewLocalImage(file, places)).rejects.toThrow(new Error(problems.owner));
    await expect(previewLocalImage(file, { ...places, roots: () => [temp] })).resolves.toBe(shown);
  });

  it("takes a temporary folder only where it says it is, or behind the system's own link on macOS", async () => {
    for (const [path, real, mac, linux] of [
      ["/tmp", "/tmp", true, true],
      ["/tmp", "/private/tmp", true, false],
      ["/var/folders/ab/c/T", "/private/var/folders/ab/c/T", true, false],
      ["/tmp", "/home/u", false, false],
      ["/tmp/mine", "/private/tmp/theirs", false, false],
      ["/", "/", false, false],
    ] as const) {
      expect([systemTempFolder(path, real, "darwin"), systemTempFolder(path, real, "linux")], `${path} at ${real}`).toEqual([mac, linux]);
    }
    const { temp, home, places } = await temporary();
    await mkdir(join(home, ".secret"));
    await writeFile(join(home, ".secret", "a.png"), png);
    const fake = join(temp, "tmp");
    await symlink(join(home, ".secret"), fake);
    await expect(previewLocalImage(join(fake, "a.png"), { ...places, temp: [fake] })).rejects.toThrow(problems.file);
    await expect(previewLocalImage(join(home, ".secret", "a.png"), { ...places, temp: [fake] })).rejects.toThrow(problems.folder);
  });

  it("keeps ~/Library and the home's hidden folders closed when the home is in a temporary folder", async () => {
    const temp = await realpath(tempDir());
    const home = join(temp, "home");
    const places = { home, worktrees: join(home, ".nimis", "worktrees"), roots: () => [], temp: [temp] };
    for (const folder of ["Library", ".config"]) {
      await mkdir(join(home, folder), { recursive: true });
      await writeFile(join(home, folder, "a.png"), png);
      await expect(previewLocalImage(join(home, folder, "a.png"), places), folder).rejects.toThrow(problems.folder);
    }
  });

  it("shows images in the asking thread's own hidden folder, but not hidden ones inside it or another's", async () => {
    const home = await realpath(tempDir());
    const own = join(home, ".nimis", "assistant");
    const other = join(home, ".nimis", "other");
    for (const folder of [own, join(own, ".cache"), other]) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "a.png"), png);
    }
    const places = { home, worktrees: join(home, ".nimis", "worktrees"), roots: () => [own, other], own };
    for (const src of ["a.png", "~/.nimis/assistant/a.png", join(own, "a.png")]) await expect(previewLocalImage(src, places), src).resolves.toBe(shown);
    for (const src of [".cache/a.png", join(other, "a.png")]) await expect(previewLocalImage(src, places), src).rejects.toThrow(problems.folder);
    await expect(previewLocalImage(join(own, "a.png"), { ...places, own: undefined })).rejects.toThrow(problems.folder);
    // A folder around the home opens nothing.
    await expect(previewLocalImage(join(own, "a.png"), { ...places, own: home })).rejects.toThrow(problems.folder);
  });

  it("leaves text previews and theme images out of the temporary folders", async () => {
    const { temp, places: { temp: _, ...places } } = await temporary();
    await writeFile(join(temp, "a.md"), "text");
    await writeFile(join(temp, "a.png"), png);
    const real = await realpath(temp);
    await expect(previewLocalFile(pathToFileURL(join(real, "a.md")).href, places)).rejects.toThrow("This file can't be previewed. Only text files");
    await expect(readThemeImage(join(real, "a.png"), places)).rejects.toThrow("Nimis can't use that file.");
  });
});
