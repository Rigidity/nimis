// What agents add to the dashboard besides questions: notes that mark PRs ready (or say why they aren't), results
// and suggested work. A PR is listed as ready only with a note, and only while nothing on GitHub or below it in its stack
// holds it up.

import { z } from "zod";
import { DASHBOARD_LIMITS, type DashboardItem, type OutcomeBody, type ReadyBody, readyGap, type SuggestionBody } from "@shared/dashboard";
import type { Project, Thread, ThreadLink } from "@shared/types";
import { openReviews } from "@shared/dashboardReview";
import { latestLink } from "@shared/readyMerges";
import { prIdentity } from "@shared/workDecision";
import { hasCredential } from "@shared/credentialMarkers";
import { dashboardImage } from "./questionImages";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { type FoundLink, type LinkContext, mustLinkTarget } from "./links";
import type { DefineTool } from "./mcp";

/** Most suggestions on the page at once. */
export const MAX_SUGGESTIONS = 5;

/** How long marking a PR waits for GitHub, which it can do without. */
const GITHUB_WAIT = 10_000;

const text = (max: number) => z.string().trim().min(1).max(max);
/** For a field that's one line, which the schema can't turn it into. */
const oneLine = (text: string) => text.replace(/\s+/g, " ");
const note = text(DASHBOARD_LIMITS.note);

const readyShape = {
  pr: z.string().trim().min(1).describe("The pull request: a URL, owner/repo#12, or #12 in your project."),
  changed: note.optional().describe("What the whole PR changes, for a user who has seen none of it yet, in a sentence or two. Not what your latest step did."),
  tested: note.optional().describe("What was tested, and what wasn't. A PR that's ready needs this and changed."),
  lookClosely: note.optional().describe('What you\'re unsure about or want checked, and where, in a few words, like "rounding on refunds".'),
  stackTitle: text(DASHBOARD_LIMITS.label).optional().describe('For a PR in a stack: what the whole stack does, in a few words, like "CSV import". It titles the stack, so don\'t repeat one PR\'s title. Needed once, for a PR on top of another. Give it again only to change it.'),
  reviewedHead: z.string().trim().toLowerCase().regex(/^[0-9a-f]{40}$/, "Give the commit's full SHA.").optional()
    .describe("The full SHA of the commit that a clean independent review covers and that was tested. A PR that's ready needs it."),
  noCi: z.literal(true).optional().describe("Only if you checked that the repository has no CI. Without it, a PR with no checks isn't listed, as they can take a minute to show after a push."),
  notReady: text(DASHBOARD_LIMITS.why).optional().describe("Why it isn't ready, instead of the fields above, like \"the refund case is untested\" or \"it conflicts with main\". Running CI alone is no reason: give reviewedHead."),
};
const suggestShape = {
  project: z.string().min(1).describe("The project's id or name, from list_projects."),
  title: text(DASHBOARD_LIMITS.title).describe('The work as the user would ask for it, like "Let guests change a booking\'s dates themselves".'),
  why: text(DASHBOARD_LIMITS.why).describe('What makes it worth doing, from what you found, in words that need no knowledge of the code, like "four of the last ten support notes asked for it".'),
  prompt: text(DASHBOARD_LIMITS.prompt).describe("The first message of the thread that would do it: outcome, target and what you already know. It hasn't seen this conversation."),
};

const outcomeShape = {
  experience: z.strictObject({
    kind: z.enum(["playtest", "demo", "listen", "preview"]).describe("What the user can try. Previewing the instructions starts nothing."),
    seconds: z.number().int().positive().max(86400).optional().describe("Known clip length or timed exercise in seconds. Omit if uncertain. Never guess."),
    group: text(DASHBOARD_LIMITS.label).optional().describe("Short shared name for related options in this project. Use the same name on each."),
    combined: z.boolean().optional().describe("True only for a session covering multiple options in this group. Keep individual options available."),
  }).optional().describe("Put a hands-on result in Things to try. Say how to try it in text. Omit for ordinary results."),
  image: dashboardImage,
  choices: z.array(text(DASHBOARD_LIMITS.title).regex(/^(?!\/)[^\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]+$/u)).min(1).max(4)
    .describe('One to four distinct next steps, like "Add CSV export" or "Compare Excel support". Each button sends exactly those words to this thread. Name the activity in each choice and use distinct messages across your experiences. No tool approvals.'),
  title: text(DASHBOARD_LIMITS.title).describe('What came of it, in one line, like "CSV is the best export format for us".'),
  text: text(DASHBOARD_LIMITS.outcome).describe("The result in Markdown, complete without this conversation: what was done or found, then what's left. Its image shows above this, or beside the title in Things to try."),
};

type ReadyArgs = z.infer<z.ZodObject<typeof readyShape>>;
type SuggestArgs = z.infer<z.ZodObject<typeof suggestShape>>;
type OutcomeArgs = z.infer<z.ZodObject<typeof outcomeShape>>;

const named = <K extends DashboardItem["body"]["kind"]>(items: DashboardItem[], kind: K) =>
  items.filter((i): i is DashboardItem<Extract<DashboardItem["body"], { kind: K }>> => i.body.kind === kind);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class DashboardNotes {
  /** Suggestions being started, so a second tap doesn't start another thread. */
  private starting = new Map<string, Promise<Thread>>();

  constructor(private readonly store: Store, private readonly backend: Backend, private readonly now: () => number,
    private readonly linkContext: (projectId: string) => LinkContext | Promise<LinkContext>) {}

  /** Writes the one note a PR has, for the thread doing the work, whether that's `self` or a thread it looks after. */
  async markReady(self: string, args: ReadyArgs): Promise<DashboardItem> {
    const links = await this.linkContext(this.backend.activeCaller(self, true).projectId);
    const { dashboard } = this.store;
    // Bringing back a note the user put away can leave two. The page shows the newest.
    const noteOn = (ref: string) => named(dashboard.open({ pr: ref }), "ready").at(-1);
    const target = mustLinkTarget(args.pr, links);
    const find = () => this.implementer(this.backend.activeCaller(self, true), target, noteOn(target.ref)?.threadId);
    let { thread, link } = find();
    const missing = (["changed", "tested"] as const).filter((field) => args[field] === undefined);
    if (args.notReady === undefined && missing.length) throw new Error(`Give ${missing.join(" and ")} for a PR that's ready, or notReady for one that isn't.`);
    if (args.notReady === undefined && !args.reviewedHead) throw new Error("Give reviewedHead, the full SHA of the commit that the clean review covers and you tested, or notReady for a PR that isn't ready.");
    if (args.notReady !== undefined && (args.reviewedHead || args.noCi)) throw new Error("Give reviewedHead for a clean review, or notReady for a PR that isn't ready, not both.");
    const before = noteOn(link.ref);
    // A PR opened or pushed just now may not have been looked at yet, so it isn't known whether it's in a stack, or that it's at that commit.
    if (args.notReady === undefined && ((!args.stackTitle && link.pr?.below === undefined) || args.reviewedHead !== link.pr?.head)) {
      await Promise.race([this.backend.refreshLinks(thread.id), new Promise((resolve) => setTimeout(resolve, GITHUB_WAIT).unref())]);
      ({ thread, link } = find());
      const now = noteOn(link.ref);
      if (now?.id !== before?.id || now?.revision !== before?.revision) throw new Error("This PR's note was changed or put away meanwhile. Check why before you mark it again.");
    }
    const below = link.pr?.below ? noteOn(link.ref.replace(/\d+$/, String(link.pr.below))) : undefined;
    const stack = args.stackTitle ? { title: oneLine(args.stackTitle), at: this.now() } : before?.body.stack ?? below?.body.stack;
    if (args.notReady === undefined && link.pr?.below && !stack) throw new Error(`Give stackTitle too, a few words on what the whole stack does, like "CSV import". ${link.ref} is on top of #${link.pr.below}, and the user sees the stack under that title.`);
    const body: ReadyBody = {
      kind: "ready", changed: args.changed ?? null, tested: args.tested ?? null, lookClosely: args.lookClosely ?? null, notReady: args.notReady ? oneLine(args.notReady) : null, ...(args.reviewedHead && { reviewedHead: args.reviewedHead }), ...(args.noCi && { noCi: true }), ...(stack && { stack }),
    };
    if (before && before.threadId !== thread.id && this.activeOwner(before)) {
      throw new Error("Another worker owns the readiness note for this PR. Ask that worker to update it.");
    }
    const item = dashboard.markReady(before, { body, ...this.about(thread), leadId: thread.id === self ? thread.parentId : self, pr: link.ref }, this.now());
    this.backend.dashboard.changed();
    return item;
  }

  activeOwner(item: DashboardItem) {
    const owner = item.threadId && this.backend.getThread(item.threadId);
    return !!owner && owner.settledAt === null && owner.links.some(l =>
      l.kind === "github-pr" && l.role === "implementing" && prIdentity(l.ref) === prIdentity(item.pr));
  }

  /** Explain the PR's own blocker first, then the stack below it. */
  whyNotListed({ body, pr, threadId }: DashboardItem, stackBlocker = this.backend.desktops.stackBlocker()): string | null {
    if (body.kind !== "ready" || body.notReady) return null;
    const key = prIdentity(pr)!;
    const linked = openReviews(this.store.pollThreads()).get(key);
    const owner = linked?.find((l) => l.thread.id === threadId);
    if (!linked || !owner) return "its thread no longer works on it";
    if (owner.thread.snoozedUntil !== null) return "its thread is snoozed";
    const link = latestLink(linked);
    const head = link.pr?.head;
    // The agent can tell a push from a mistyped commit.
    if (body.reviewedHead && head && head !== body.reviewedHead) return `GitHub shows commit ${head.slice(0, 12)}, not the reviewed one`;
    const gap = readyGap(body, link);
    if (gap) return gap;
    const below = link.pr?.below;
    if (below === undefined) return "checking GitHub";
    return below ? stackBlocker(key, below) : null;
  }

  /** The open thread here that's doing the PR's work, and its link to it. */
  private implementer(caller: Thread, { kind, ref }: FoundLink, owner?: string | null): { thread: Thread; link: ThreadLink } {
    if (kind === "jira") throw new Error("That isn't a GitHub pull request. Give its URL or owner/repo#12.");
    const watched = new Set(this.store.watching(caller.id).map((w) => w.threadId));
    const near = [caller, ...this.backend.listThreads().filter((t) => t.id !== caller.id && t.settledAt === null && (t.parentId === caller.id || watched.has(t.id)))];
    const found = near.flatMap((thread) => thread.links
      .filter((l) => l.kind === "github-pr" && l.role === "implementing" && prIdentity(l.ref) === prIdentity(ref))
      .map((link) => ({ thread, link })));
    // A worker's PR is linked to its lead too, but the worker is who did it.
    const own = found.find(({ thread }) => thread.id === owner) ?? found.find(({ thread }) => thread.id !== caller.id) ?? found[0];
    if (!own) throw new Error(`No thread of yours on this computer has ${ref} linked as a PR it's implementing. Use link first if it's your work.`);
    if (own.link.state === "merged" || own.link.state === "closed") throw new Error(`That PR is already ${own.link.state}.`);
    return own;
  }

  suggest(self: string, { project, title: rawTitle, why, prompt }: Omit<SuggestArgs, "project"> & { project: Project }): DashboardItem {
    const title = oneLine(rawTitle);
    const caller = this.backend.activeCaller(self, "personal");
    const { dashboard } = this.store;
    const twin = named(dashboard.suggestions(project.id), "suggestion").filter((i) => same(i.body.title, title));
    if (twin.some((i) => i.closed?.reason === "started")) throw new Error("The user already started this.");
    if (twin.some((i) => i.closed?.reason === "dismissed")) throw new Error("The user put this suggestion away. Don't suggest it again unless they ask.");
    const before = twin.find((i) => i.state === "open");
    if (before && before.threadId !== self) throw new Error("Another thread has already suggested this.");
    if (before && this.starting.has(before.id)) throw new Error("The user is already starting this suggestion.");
    const body: SuggestionBody = { kind: "suggestion", title, why: oneLine(why), prompt };
    const shown = named(dashboard.open(), "suggestion");
    if (!before && shown.length >= MAX_SUGGESTIONS) {
      throw new Error(`The dashboard already shows ${MAX_SUGGESTIONS} suggestions: ${shown.map((i) => `"${i.body.title}" (${i.id})`).join(", ")}. Withdraw a weaker one of yours with close_item, or don't add this.`);
    }
    const item = before ? dashboard.reword(before.id, body, this.now())
      : dashboard.add({ body, ...this.about(caller), projectId: project.id, projectName: project.name, leadId: caller.parentId }, this.now());
    this.backend.dashboard.changed();
    return item;
  }

  async shareOutcome(self: string, { title: rawTitle, text, choices, experience, image }: OutcomeArgs, signal?: AbortSignal): Promise<DashboardItem> {
    const { questionImages } = this.backend;
    const picked = await questionImages.pick(self, [image]);
    signal?.throwIfAborted();
    const caller = this.backend.activeCaller(self, "personal");
    const steps = choices.map(oneLine);
    if (new Set(steps.map(step => step.toLowerCase())).size !== steps.length) throw new Error("Give different next steps.");
    const body: OutcomeBody = { kind: "outcome", title: oneLine(rawTitle), text, choices: steps };
    const { dashboard } = this.store;
    const own = named(dashboard.open({ threadId: self }), "outcome");
    const before = own.find(i => same(i.body.title, body.title));
    // A one-tap message carries only the chosen words. Keep the options distinguishable even in a queue.
    if (experience && own.some(i => i !== before && i.body.experience && i.body.choices?.some(c => steps.some(s => same(s, c))))) {
      throw new Error("Another experience in this thread offers the same message. Name this activity in each choice.");
    }
    if (experience?.combined && !experience.group) throw new Error("Name the group for a combined session.");
    if (hasCredential([experience?.group, image?.alt].join("\n"))) throw new Error("Leave passwords and keys out of the preview.");
    if (experience) body.experience = { ...experience, ...(experience.group && { group: oneLine(experience.group) }) };
    if (before?.body.saved) body.saved = true;
    if (before?.body.movedToTry) body.movedToTry = true;
    // One the user replied to or dismissed is closed. Sharing it again still keeps its image.
    const last = before ?? named(dashboard.closed(self), "outcome").find(i => same(i.body.title, body.title));
    const images = image ? [questionImages.chosen(picked, image, oneLine(image.alt), null)] : image === null || last?.closed?.reason === "withdrawn" ? undefined : last?.images;
    const stored = images ? { ...body, images } : body;
    const item = questionImages.save(self, picked, () => before ? dashboard.reword(before.id, stored, this.now())
      : dashboard.add({ body: stored, ...this.about(caller), leadId: caller.parentId }, this.now()));
    this.backend.dashboard.changed();
    return item;
  }

  /** Starts a suggestion's thread as New thread would, with the project's defaults. */
  start(id: string): Promise<Thread> {
    const going = this.starting.get(id);
    if (going) return going;
    const start = this.startThread(id).finally(() => this.starting.delete(id));
    this.starting.set(id, start);
    return start;
  }

  private async startThread(id: string): Promise<Thread> {
    const item = this.store.dashboard.get(id);
    if (item?.body.kind !== "suggestion" || item.state !== "open") throw new Error("That suggestion is no longer on the dashboard.");
    if (!item.projectId) throw new Error("Its project was removed from Nimis.");
    const { title, prompt } = item.body;
    // An agent wrote it, so it isn't sent as the user's own words. Its title says what was suggested, which linked
    // desktops aren't shown while any thread is hidden. A hidden thread's suggestion starts hidden.
    const hidden = this.store.hasHiddenThreads() && { hideFromComputers: true };
    const thread = await this.backend.createThread({ projectId: item.projectId, prompt, suggestedTitle: title, ...hidden }, undefined, [], undefined, undefined, { suggestion: true, creator: this.store.dashboard.author(id) });
    this.store.dashboard.close(id, "started", this.now());
    this.backend.dashboard.changed();
    return thread;
  }

  /** A PR that's merged or closed needs no note. */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state">): void {
    if (link.kind !== "github-pr" || (link.state !== "merged" && link.state !== "closed")) return;
    const done = named(this.store.dashboard.open(), "ready").filter((i) => i.pr && prIdentity(i.pr) === prIdentity(link.ref));
    for (const item of done) this.store.dashboard.close(item.id, "withdrawn", this.now(), `Its PR was ${link.state}.`);
    if (done.length) this.backend.dashboard.changed();
  }

  private about(thread: Thread) {
    const project = this.store.getProject(thread.projectId);
    return { threadId: thread.id, threadTitle: thread.title, projectId: project?.id ?? null, projectName: project?.name ?? "No project" };
  }
}

export function dashboardNoteTools(define: DefineTool, mustProject: (backend: Backend, idOrName: string) => Project) {
  return {
    mark_ready: define({
      description:
        "Record that clean independent review covers a PR's current changes, even while CI runs. The user's dashboard lists it as ready once GitHub shows that the reviewed commit's checks passed. " +
        "Substantive fixes need fresh independent review. If review stops without a clean result, still publish as requested and call this with notReady explaining why. " +
        "Mark each qualifying PR of a stack. One is listed only while those below it are ready too, each linked to a visible open worker on this or a linked computer. " +
        "GitHub calls a stacked PR mergeable even if it conflicts with the default branch, so check that yourself. " +
        "Only marked PRs appear in Ready. They stay listed whatever their threads do next, until a new commit or until GitHub shows something left to do, like a failing check or an unresolved comment. " +
        "After any push, including a rebase or conflict fix, call this again with the new commit once review covers it, as long as list_dashboard still lists its note and the user hasn't asked to hold it. notListed in the result says what a PR still waits for, including a PR below it in the stack. " +
        "If you go back to work on it or it stops being ready, call this again with notReady. It approves nothing.",
      shape: readyShape,
      run: async ({ backend, self }, args) => {
        const item = await backend.notes.markReady(self, args);
        const notListed = backend.notes.whyNotListed(item);
        return { itemId: item.id, pr: item.pr, ...(notListed && { notListed }) };
      },
    }),
    share_outcome: define({
      description:
        "Share a result only when the user can act on it here. Give concrete choices they can send back to you in one tap. Leave reports with no next step in chat. " +
        "Nimis already lists merged PRs and a finished thread's final reply, so don't repeat those. The same title replaces yours. Only its image stays unless you pass another or null, even after the user replied to it. Pass experience again to keep it in Things to try.",
      shape: outcomeShape,
      run: async ({ backend, self, call }, args) => {
        const { id, threadId, images } = await backend.notes.shareOutcome(self, args, call.signal);
        return { itemId: id, image: backend.questionImages.status(threadId, images?.[0]) };
      },
    }),
    suggest_work: define({
      description:
        `Suggest work the user can start from their dashboard with one tap. Only for something you came across that's worth doing and isn't part of your task. Don't repeat what they turned down. Up to ${MAX_SUGGESTIONS} show at once. The same title and project replaces yours, and close_item withdraws it.`,
      shape: suggestShape,
      run: ({ backend, self }, args) => ({ itemId: backend.notes.suggest(self, { ...args, project: mustProject(backend, args.project) }).id, note: "Suggested, not approved. Don't start it yourself." }),
    }),
  };
}
