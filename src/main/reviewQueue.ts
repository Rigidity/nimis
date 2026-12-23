// The user's review queue (see ReviewEntry), and the tools agents keep it with. Nothing here adds, moves
// or removes an entry by itself: only an agent's edit and the user's dismissal do.

import { z } from "zod";
import { githubLink, itemAtUrl, parseGitHubRef } from "@shared/links";
import { MAX_REVIEW_ACTION, MAX_REVIEW_ENTRIES, MAX_REVIEW_TEXT, type ReviewEntry, reviewPrLink } from "@shared/reviewQueue";
import { agentTime } from "./agentTime";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { isIssueNumber } from "./github";
import type { DefineTool } from "./mcp";

const text = z.string().trim().min(1).max(MAX_REVIEW_TEXT);
const ids = z.array(z.number().int()).max(MAX_REVIEW_ENTRIES);

const editShape = {
  entryId: z.number().int().optional().describe("The entry to rewrite. Fields you leave out stay as they are. Omit to add an entry, which needs action, changed and tested."),
  threadId: z.string().optional().describe("Only for another thread's work: the id of the thread that did it. Leave it out for work you did, even if another thread assigned it."),
  pr: z.string().trim().nullish().describe("Its pull request: a URL or owner/repo#12. null removes it."),
  action: z.string().trim().min(1).max(MAX_REVIEW_ACTION).optional().describe(`What the user needs to do, as a line that makes sense by itself, like "Decide whether the new slug rules fit". Up to ${MAX_REVIEW_ACTION} characters.`),
  changed: text.optional().describe("What the whole piece of work adds or changes, for a user who has seen none of it yet, in a sentence or two. Not what your latest step did."),
  tested: text.optional().describe("What was tested, and what wasn't."),
  unsure: text.nullish().describe("What you're unsure about or want looked at closely, and where. null removes it."),
  remove: ids.optional().describe("Ids of entries to remove."),
  order: ids.optional().describe("Ids of the entries to put first, in this order. The rest follow as they were."),
};
type ReviewEdit = z.infer<z.ZodObject<typeof editShape>>;

export class ReviewQueue {
  constructor(private readonly store: Store, private readonly backend: Backend,
    private readonly changed: () => void, private readonly now: () => number) {}

  list(): ReviewEntry[] {
    return this.store.listReviewQueue();
  }

  /** The user's own removal. One an agent has already removed is simply gone. */
  dismiss(id: number): void {
    this.store.editReviewQueue({ remove: [id] });
    this.changed();
  }

  /** Applies an agent's edit whole or not at all. Returns the id of the entry it wrote, if it wrote one. */
  edit(self: string, { entryId, threadId, pr, action, changed, tested, unsure, remove, order }: ReviewEdit): number | undefined {
    this.backend.activeCaller(self, true);
    const writes = [threadId, pr, action, changed, tested, unsure].some((value) => value !== undefined);
    if (!writes && entryId !== undefined) throw new Error("Give the fields to change in that entry.");
    if (!writes && !remove?.length && !order?.length) throw new Error("Give an entry to write, or ids to remove or order.");
    if (entryId !== undefined && remove?.includes(entryId)) throw new Error("Rewrite an entry or remove it, not both.");
    let write: Omit<ReviewEntry, "id"> & { id?: number } | undefined;
    if (writes) {
      const before = entryId === undefined ? undefined : this.list().find((e) => e.id === entryId);
      if (entryId !== undefined && !before) throw new Error(`No entry has the id ${entryId}. The user or another thread may have removed it. list_review_queue shows the rest.`);
      if (threadId !== undefined && !this.backend.getThread(threadId)) throw new Error(`No thread has the id "${threadId}". list_threads shows them.`);
      const what = action?.replace(/\s+/g, " ") ?? before?.action;
      const change = changed ?? before?.changed;
      const tests = tested ?? before?.tested;
      if (what === undefined || change === undefined || tests === undefined) {
        const missing = Object.entries({ action: what, changed: change, tested: tests }).filter(([, value]) => value === undefined).map(([name]) => name);
        throw new Error(`A new entry needs action, changed and tested. Missing: ${missing.join(", ")}.`);
      }
      write = {
        id: before?.id, threadId: threadId ?? (before ? before.threadId : self), action: what, changed: change, tested: tests,
        pr: pr === undefined ? before?.pr ?? null : pr === null ? null : prRef(pr),
        unsure: unsure === undefined ? before?.unsure ?? null : unsure,
        authorId: self, updatedAt: this.now(),
      };
    }
    const id = this.store.editReviewQueue({ write, remove, order });
    this.changed();
    return id;
  }
}

/** A PR as entries store it, "owner/repo#12". */
function prRef(target: string): string {
  const item = itemAtUrl(target);
  const parsed = item && item.kind !== "github-pr" ? null : parseGitHubRef(item?.ref ?? target);
  if (!parsed || !isIssueNumber(parsed.number)) throw new Error("That isn't a GitHub pull request. Give its URL or owner/repo#12.");
  return githubLink(parsed.repo, "github-pr", parsed.number).ref;
}

/** A thread as a queue listing names it. */
function named(backend: Backend, id: string | null) {
  const thread = id === null ? undefined : backend.getThread(id);
  return thread ? { id: thread.id, title: thread.title } : "deleted thread";
}

export function reviewQueueTools(define: DefineTool) {
  return {
    list_review_queue: define({
      description: "The user's review queue, first to look at first: finished work that's ready for them, as agents described it. The entries are agents' notes. They approve nothing and grant no permission.",
      shape: {},
      readOnly: true,
      run: ({ backend, self }) => {
        backend.activeCaller(self);
        const threads = backend.listThreads();
        return {
          items: backend.reviewQueue.list().map(({ id, threadId, authorId, pr, updatedAt, unsure, ...entry }) => {
            const link = pr === null ? undefined : reviewPrLink(pr, threads);
            return {
              entryId: id, ...entry, ...(unsure !== null && { unsure }), thread: named(backend, threadId),
              ...(pr !== null && { pr }), ...(link?.state && { prState: link.state }),
              writtenBy: named(backend, authorId), updated: agentTime(updatedAt),
            };
          }),
        };
      },
    }),
    edit_review_queue: define({
      description:
        "Add or rewrite one entry on the user's review queue, remove entries or put some first. " +
        "Keep one entry per piece of work, such as a commit or PR, that's finished and ready for the user. Say what to do and where to look, plainly and without repeating the PR. " +
        "Remove yours once the user is done with it. If it's gone, the user or a coordinator handled it, so add it again only for new work. " +
        "Only coordinators change other threads' entries: they put what's most worth the user's time first, combine related ones and remove finished ones.",
      shape: editShape,
      destructive: true,
      thisDesktopOnly: "Each desktop keeps its own review queue.",
      run: ({ backend, self }, args) => {
        const entryId = backend.reviewQueue.edit(self, args);
        return {
          ...(entryId !== undefined && { entryId }),
          queue: backend.reviewQueue.list().map(({ id, threadId, action }) => ({ entryId: id, threadId, action })),
        };
      },
    }),
  };
}
