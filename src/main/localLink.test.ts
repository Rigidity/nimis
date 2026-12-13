import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { externalLinkAllowed, localLinkSender, viewLocalLink } from "./localLink";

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
