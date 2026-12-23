import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FileChange, RollbackPreview } from "@shared/types";
import { RollBackView, RolledBackRow } from "./RollBack";
import { TooltipProvider } from "@/components/ui/tooltip";

// The dialog's portal doesn't render on the server.
vi.mock("@/components/ui/dialog", () => {
  const plain = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return { Dialog: plain, DialogContent: plain, DialogDescription: plain, DialogFooter: plain, DialogTitle: plain };
});

const file = (path: string, status: FileChange["status"]): FileChange => ({ path, status, added: 2, removed: 1 }) as FileChange;
const plain: Extract<RollbackPreview, { blocked: null }> = { blocked: null, state: "s", files: [file("a.txt", "modified")], between: [], left: [], commits: [], staged: false, returnsTo: null };
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");
const view = (over: Partial<Parameters<typeof RollBackView>[0]> = {}) => renderToStaticMarkup(createElement(RollBackView, {
  undo: false, local: false, preview: plain, ports: [], queued: 0, error: null, working: false, onSubmit: vi.fn(), onClose: vi.fn(), ...over,
}));
const button = (html: string, label: string) => new RegExp(`<button[^>]*>${label}</button>`).exec(html)![0];

describe("the rollback confirmation", () => {
  it("says what would change, and only what applies", () => {
    const html = view();
    expect(text(html)).toMatch(/1 file changes.*Change back a\.txt/);
    expect(text(html)).toContain("Ignored files and other repositories in the folder are never changed, and changes in them aren’t listed.");
    expect(text(html)).not.toMatch(/commit|[Ss]taged|goes back to|queued|Stops|Edited outside|can’t be put back/);
    expect(button(html, "Roll back")).not.toContain('disabled=""');
  });

  it("warns of the user's own edits, files it can't put back, commits, staging, the provider, the queue and servers", () => {
    const said = text(view({
      local: true, ports: [3000], queued: 2,
      preview: { ...plain, files: [file("a.txt", "modified"), file("b.txt", "deleted")], between: ["a.txt"], left: ["big.bin"], commits: ["Add b", "2", "3", "4", "5", "6", "7"], staged: true, returnsTo: "codex" },
    }));
    for (const part of ["the project folder", "2 files change", "a.txt Edited outside a turn", "Delete b.txt", "1 file also changed outside this thread’s turns, probably by you. That edit is undone too.",
      "1 file can’t be put back and stays as it is", "big.bin", "7 commits made since stay on the branch", "Add b 2 3 4 5 6 7", "Staged changes are unstaged", "goes back to Codex, which ran that turn.", "2 queued messages wait", "port 3000"]) {
      expect(said).toContain(part);
    }
  });

  it("says why it can't be done, and doesn't let it", () => {
    const html = view({ preview: { blocked: "Another thread is working in this folder." } });
    expect(html).toMatch(/role="alert".*Another thread is working/);
    expect(text(html)).not.toContain("a.txt");
    expect(button(html, "Roll back")).toContain('disabled=""');
    expect(button(view({ preview: null }), "Roll back")).toContain('disabled=""');
    expect(button(view({ working: true }), "Rolling back…")).toContain('disabled=""');
    // One that failed can be tried again.
    const failed = view({ error: "Session not found." });
    expect(failed).toMatch(/role="alert".*The last try failed\. Session not found/);
    expect(button(failed, "Roll back")).not.toContain('disabled=""');
    // Beside what stops it now, but not twice.
    expect(text(view({ error: "Session not found.", preview: { blocked: "A turn is running." } }))).toMatch(/The last try failed\. Session not found\. A turn is running\./);
    expect(text(view({ error: "A turn is running.", preview: { blocked: "A turn is running." } }))).not.toContain("The last try failed");
  });

  it("doesn't promise that undoing brings back what can't be", () => {
    const said = text(view({ undo: true, preview: { ...plain, files: [], left: ["big.bin"], returnsTo: "codex" } }));
    expect(said).toContain("The thread goes back to Codex.");
    expect(said).toContain("Undo the rollback");
    // An Undo can't be undone.
    expect(text(view({ undo: true, preview: { ...plain, between: ["a.txt"] } }))).toContain("That edit is undone too, for good.");
    expect(said).toContain("1 file can’t be put back");
    expect(said).toContain("No files change.");
    // It does change those the rollback wrote.
    expect(said).not.toContain("Ignored files");
  });
});

describe("the timeline's row", () => {
  const row = (over: object = {}, onUndo?: () => void) => text(renderToStaticMarkup(createElement(TooltipProvider, null,
    createElement(RolledBackRow, { item: { kind: "rolled-back", key: "9", prompt: "Add things", undo: false, at: 0, ...over }, link: createElement("i", null, "2 files"), onUndo }))));
  it("says where the thread went back to, with what that changed and Undo while it can be", () => {
    expect(row({}, vi.fn())).toMatch(/Rolled back to after “Add things”.*2 files.*Undo/);
    expect(row()).not.toContain("Undo");
    expect(row({ provider: "claude" })).toContain("Back on Claude");
    expect(row({ undo: true, prompt: null })).toContain("Rollback undone");
  });
  it("says what happened to one that stopped partway", () => {
    expect(row({ cutShort: "Rolling back stopped partway." }, vi.fn())).toMatch(/Undo puts the files back\. Rolling back stopped partway\./);
    expect(row({ cutShort: "Rolling back stopped partway." })).not.toContain("Undo");
  });
});
