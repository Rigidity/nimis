import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import type { PrivateThreads as Pending } from "@shared/types";
import { Dialog } from "@/components/ui/dialog";
import { drafts } from "./drafts";
import { askAtLaunch, deletePrivateThread, deletionNote, focusDialog, PrivateThreadsPrompt, withStuck } from "./PrivateThreads";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }));
vi.mock("./drafts", () => ({ drafts: { discardThread: vi.fn() } }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const thread = { id: "t", title: "Trip ideas", project: "app" as string | null, updatedAt: 0, worktree: null, leftover: null as string | null };
const path = "/worktrees/app/t";
const atRisk = "it has uncommitted changes";

it("says what deleting a private thread does to its files", () => {
  expect(deletionNote(thread)).toBe("Files in the project stay as they are.");
  expect(deletionNote({ ...thread, project: null })).toBe("Files it saved stay in its folder.");
  expect(deletionNote({ ...thread, worktree: { path, atRisk: null } })).toMatch(/worktree goes too/);
  // Unsaved work is never deleted, and the user is told where it is and why.
  expect(deletionNote({ ...thread, worktree: { path, atRisk } })).toBe(`Its worktree stays in ${path}, because it has uncommitted changes.`);
});

it("deletes a worktree only when nothing in it would be lost, and the unsent draft only with the thread", async () => {
  const deleteThread = vi.fn(async () => ({ keptBranch: null }));
  vi.stubGlobal("window", { nimis: { deleteThread } });
  const stuck = vi.fn();
  await deletePrivateThread(thread, stuck);
  await deletePrivateThread({ ...thread, worktree: { path, atRisk: null } }, stuck);
  await deletePrivateThread({ ...thread, worktree: { path, atRisk } }, stuck);
  expect(deleteThread.mock.calls).toEqual([["t", false], ["t", true], ["t", false]]);
  expect(drafts.discardThread).toHaveBeenCalledTimes(3);
  deleteThread.mockRejectedValueOnce(new Error("busy"));
  await expect(deletePrivateThread(thread, stuck)).rejects.toThrow("busy");
  expect(drafts.discardThread).toHaveBeenCalledTimes(3);
  expect(stuck).not.toHaveBeenCalled();
});

it("says why a worktree git won't remove stays, and then deletes the thread without it", async () => {
  const deleteThread = vi.fn(async () => ({ keptBranch: null }));
  vi.stubGlobal("window", { nimis: { deleteThread } });
  deleteThread.mockRejectedValueOnce(new Error("Error invoking remote method 'deleteThread': Error: cannot remove a locked working tree"));
  const listed = { ...thread, worktree: { path, atRisk: null } };
  let why: string | undefined;
  await expect(deletePrivateThread(withStuck(listed, why), (reason) => { why = reason; })).rejects.toThrow("locked");
  const again = withStuck(listed, why);
  expect(deletionNote(again)).toBe(`Its worktree stays in ${path}, because Nimis couldn't remove it (cannot remove a locked working tree).`);
  await deletePrivateThread(again, () => {});
  expect(deleteThread.mock.calls).toEqual([["t", true], ["t", false]]);
  expect(withStuck(thread, why)).toBe(thread);
  // One Git only partly removed isn't a worktree any more, but its files are still somewhere.
  expect(deletionNote({ ...thread, leftover: `Some files are left in ${path}.` })).toBe(`Some files are left in ${path}. They stay there.`);
});

/** Runs askAtLaunch over these answers in turn. */
function launch(...answers: (Partial<Pending> | Error)[]) {
  let send = (_: { type: string }) => {};
  vi.stubGlobal("window", { nimis: { onEvent: (cb: typeof send) => { send = cb; return () => {}; } } });
  const load = vi.fn(async () => {
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return { threads: [], unread: 0, copies: [], ...next };
  });
  const open = vi.fn();
  askAtLaunch(load, open);
  return { load, open, resync: () => send({ type: "resync" }), other: () => send({ type: "thread-updated" }) };
}

it("opens at launch only when something waits for the user or hasn't been read", async () => {
  const copies = ["/data/nimis.db.before-private-fold"];
  const seen = (paths: unknown) => vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(paths) });
  for (const [saved, pending, opens] of [
    [[], {}, false], [[], { threads: [thread] }, true], [[], { unread: 1 }, true],
    [[], { copies }, true], [copies, { copies }, false], [copies, { copies: [...copies, "/data/newer"] }, true], [7, { copies }, true],
    [copies, { copies, threads: [thread] }, true],
  ] as [unknown, Partial<Pending>, boolean][]) {
    seen(saved);
    const { open } = launch(pending);
    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalled());
    expect(open, JSON.stringify([saved, pending])).toHaveBeenCalledTimes(opens ? 1 : 0);
    vi.clearAllMocks();
  }
});

it("says when it couldn't check, asks again on Retry, and opens by itself only once", async () => {
  const { load, open, resync, other } = launch(new Error("busy"), { threads: [thread] }, { threads: [thread] });
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(open).not.toHaveBeenCalled();
  other();
  expect(load).toHaveBeenCalledTimes(1);
  const { action } = vi.mocked(toast.error).mock.calls[0][1] as unknown as { action: { onClick: () => void } };
  action.onClick();
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(toast.dismiss).toHaveBeenCalledTimes(1);
  // The user may have closed it since.
  resync();
  await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalledTimes(2));
  expect(open).toHaveBeenCalledTimes(1);
});

it("doesn't put focus on a button that answers", () => {
  const e = { preventDefault: vi.fn(), currentTarget: { focus: vi.fn() } };
  focusDialog(e as unknown as Event);
  expect(e.preventDefault).toHaveBeenCalledOnce();
  expect(e.currentTarget.focus).toHaveBeenCalledOnce();
});

function markup(pending: Pending, confirming: string | null = null) {
  const nothing = () => {};
  return renderToStaticMarkup(createElement(Dialog, { open: true }, createElement(PrivateThreadsPrompt, {
    pending, busy: null, confirming, setConfirming: nothing, keep: nothing, keepAll: nothing, remove: nothing, close: nothing,
  })));
}

it("says who sees a kept thread, what's withheld until then, and which database copies stay", () => {
  const copy = "/data/nimis.db.before-private-fold";
  const pending = { threads: [{ ...thread, worktree: { path, atRisk } }], unread: 0, copies: [copy] };
  const html = markup(pending);
  for (const text of ["Keep or delete your private threads?", "they can&#x27;t run", "becomes an ordinary thread", "Agents and search on this computer can see it",
    "connected phone", "starts hidden from your other computers", "worktree stays if deleted", 'aria-label="Keep Trip ideas"', 'aria-label="Delete Trip ideas"', copy, "Decide later"]) {
    expect(html).toContain(text);
  }
  // Deleting takes a second step, which says what stays.
  expect(html).not.toContain("for good");
  const confirming = markup(pending, "t");
  expect(confirming).toContain("Delete this thread and its history for good?");
  expect(confirming).toContain(path);
  // With nothing left to answer, only the copies are left to read about.
  const done = markup({ threads: [], unread: 0, copies: [copy] });
  expect(done).toContain(copy);
  expect(done).not.toContain("Decide later");
  // Nothing is asked about ones that couldn't be read in.
  const unread = markup({ threads: [], unread: 2, copies: [] });
  expect(unread).toContain("2 conversations");
  for (const asking of ["Until you decide", "Decide later"]) expect(unread).not.toContain(asking);
});
