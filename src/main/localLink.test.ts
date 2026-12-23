import { chmod, link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { guardsTellCaseApart, tempDir } from "../test/helpers";
import { externalLinkAllowed, followedLink, localLinkSender, previewLocalFile, previewLocalImage, revealLocalLink, viewLocalLink } from "./localLink";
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

  it("reads an image from any path, whatever its name, through links, and relative to the home or the given thread", async () => {
    const home = tempDir();
    const cwd = tempDir();
    const elsewhere = tempDir();
    for (const folder of [join(home, ".config"), join(home, "Library"), join(cwd, ".cache")]) await mkdir(folder);
    for (const file of [join(home, "a b.png"), join(home, ".config", "a.png"), join(home, "Library", "a.png"), join(cwd, "a.png"), join(cwd, ".cache", "a.png"),
      join(elsewhere, "a.png"), join(elsewhere, ".hidden"), join(elsewhere, "one.png")]) await writeFile(file, png);
    await writeFile(join(elsewhere, "run.png"), png, { mode: 0o755 });
    await link(join(elsewhere, "one.png"), join(elsewhere, "two.png"));
    await symlink(join(home, ".config", "a.png"), join(elsewhere, "alias.png"));
    await symlink(home, join(elsewhere, "folder"));
    for (const src of ["~/a%20b.png", pathToFileURL(join(home, "a b.png")).href, "~/.config/a.png", "~/Library/a.png", "a.png", "./a.png", ".cache/a.png",
      ...["a.png", ".hidden", "two.png", "run.png", "alias.png", "folder/.config/a.png"].map((file) => join(elsewhere, file))]) {
      await expect(previewLocalImage(src, home, cwd), src).resolves.toBe(shown);
    }
  });

  it("says why a file can't show, without its path or what the filesystem said", async () => {
    const home = tempDir();
    const at = (file: string) => join(home, file);
    await writeFile(at("a.png"), png);
    await writeFile(at("fake.png"), "<svg></svg>");
    await writeFile(at("largest.png"), Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024 - png.length)]));
    await writeFile(at("large.png"), Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]));
    await mkdir(at("folder.png"));
    execFileSync("mkfifo", [at("pipe.png")]);
    await symlink(at("pipe.png"), at("pipe-link.png"));
    await symlink(at("gone.png"), at("dangling.png"));
    await writeFile(at("locked.png"), png, { mode: 0o000 });
    const missing = "The file is missing or can't be read. If it was temporary, it may have been deleted.";
    const type = "It isn't a PNG, JPEG, GIF or WebP image.";
    for (const [src, why] of [
      ["~/gone.png", missing], ["~/dangling.png", missing], ["a.png", missing], ["~/../a.png", missing], ["https://example.org/a.png", missing],
      ["~/fake.png", type], ["~/folder.png", type], ["~/pipe.png", type], ["~/pipe-link.png", type], ["/dev/zero", type],
      ["~/large.png", "It's larger than 8 MB."],
      ...(process.getuid?.() ? [["~/locked.png", missing]] : []),
    ]) {
      await expect(previewLocalImage(src, home), src).rejects.toThrow(new Error(why));
    }
    await expect(previewLocalImage("~/largest.png", home)).resolves.toContain("data:image/png;base64,");
  });
});
