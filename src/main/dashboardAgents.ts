// The agents' half of the dashboard: asking without stopping, recording a choice made for now, seeing
// what's open and closing it. Images go through questionImages.ts.
// None can approve anything or answer for the user, which is why ask_user and close_item skip the ordinary permission check
// (see RunnerHooks.requestApproval in backend.ts).

import { z } from "zod";
import {
  DASHBOARD_LIMITS as MAX, isQuestion,
  type DashboardItem, type QuestionBody, type QuestionItem,
  type QuestionImage,
} from "@shared/dashboard";
import { hasCredential } from "@shared/credentialMarkers";
import { itemAtUrl, parseGitHubRef } from "@shared/links";
import { questionList } from "@shared/questions";
import type { ReplyBlock, Thread } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Backend } from "./backend";
import { CARRY_ON, flat, saidShortly } from "./dashboardText";
import type { Store } from "./db";
import { openWork } from "./links";
import type { DefineTool } from "./mcp";
import { dashboardImage, type ImageInput, type PickedImages } from "./questionImages";

/** Most questions a thread can have waiting at once, and again as many choices made for now. */
export const MAX_ASKED = 3;
export const MAX_ASKED_ASSISTANT = 12;
/** Most items list_dashboard gives. */
const MAX_LISTED = 40;

const line = (max: number) => z.string().trim().min(1).max(max);
const reliedOn = z.strictObject({
  label: line(MAX.title).describe('What it is, in words the user knows, like "Search filters".'),
  threadId: z.string().trim().min(1).optional().describe("Its thread on this computer, if it's another thread's work."),
  pr: z.string().trim().min(1).optional().describe("Its pull request, if it has one: a URL or owner/repo#12."),
});

const askShape = {
  image: dashboardImage,
  question: line(MAX.question).describe('One plain question about what the user will notice, ending in "?". Like "Should guests still see a booking after they cancel it?"'),
  context: z.string().trim().min(1).max(MAX.context).describe("Why it came up, for someone who hasn't seen this conversation. No jargon, ids or commit hashes. The question's image shows below this text."),
  options: z.array(z.strictObject({
    label: line(MAX.label),
    renamedFrom: line(MAX.label).optional().describe("With itemId: the label this choice had before, if this call changes it. Its image stays with it. Leave it out of later calls."),
    image: dashboardImage,
    consequence: line(MAX.consequence).describe("What picking it means for the user, not how it's built."),
  })).min(2).max(4).describe('The choices that really differ. Not "Other": the user can always write their own.'),
  recommended: line(MAX.label).describe("The label of the choice you recommend. With decidedForNow, the one you made."),
  why: line(MAX.why).describe("Why you recommend it, in a sentence."),
  held: line(MAX.held).optional().describe("What waits for the answer. Required unless decidedForNow."),
  carryingOn: line(MAX.held).optional().describe("What you'll do meanwhile, if anything."),
  pr: z.string().trim().min(1).optional().describe("The pull request it's about: a URL, owner/repo#12, or #12 if your thread has it linked. Defaults to the only one your thread is implementing."),
  itemId: z.string().trim().min(1).optional().describe("Update this item of yours instead: to reword it, ask what's still open, or answer what the user wrote instead of choosing."),
  reply: z.string().trim().min(1).max(MAX.reply).optional().describe("With itemId: your answer to what the user wrote instead of choosing."),
  decidedForNow: z.strictObject({
    costNow: line(MAX.cost).describe('What changing it takes now, like "One short turn".'),
    costLater: line(MAX.cost).optional().describe("What it takes once `until` has happened. Required unless until is never."),
    until: z.enum(["merge", "release", "step", "never"]).describe("What makes it expensive to change: merging its PR, a release, a step you name, or nothing."),
    step: line(MAX.title).optional(),
    reached: z.enum(["soon", "hard"]).optional().describe("For a release or step: it's about to happen (soon) or has happened (hard). Update the item when that changes."),
    reliedOnBy: z.array(reliedOn).max(10).optional().describe("Other work that builds on the choice."),
  }).optional().describe("Set when you've made this choice yourself for now, so that work goes on. Only for one that's cheap to change. Anything that can't be undone, costs money, or that others will see waits for the user."),
  userRequested: z.boolean().optional().describe("When the user asked for this. Asks here, or decides for them, even where this thread's setting wouldn't."),
};
type AskArgs = z.infer<z.ZodObject<typeof askShape>>;

const closeShape = {
  itemId: z.string().trim().min(1),
  as: z.enum(["withdrawn", "answered-in-chat", "done"]).describe("withdrawn: it no longer matters. answered-in-chat: the user answered in a message to you. done: you finished redoing a choice they changed."),
  note: z.string().trim().min(1).max(MAX.answer).describe("withdrawn: why. answered-in-chat: the user's own words, one or more whole sentences copied exactly from their message. done: what you changed, and anything you couldn't undo."),
};
type CloseArgs = z.infer<z.ZodObject<typeof closeShape>>;

/** Whether `quote` is whole sentences or lines of `text`: a part of one can say the opposite. */
export function says(text: string, quote: string): boolean {
  // Not a question mark: a question isn't an answer.
  const end = /[.!;:,\s]+$/;
  const words = sentences(quote).join(" ").replace(/^"(.*)"$/, "$1").replace(end, "");
  if (!words) return false;
  let all = "";
  const starts = new Set<number>();
  const ends = new Set<number>();
  for (const sentence of sentences(text)) {
    if (all) all += " ";
    starts.add(all.length);
    all += sentence;
    ends.add(all.length - (end.exec(sentence)?.[0].length ?? 0));
  }
  for (let at = all.indexOf(words); at >= 0; at = all.indexOf(words, at + 1)) if (starts.has(at) && ends.has(at + words.length)) return true;
  return false;
}
/** The sentences and lines of `text`, without what marks an item of a list. */
const sentences = (text: string) => text.split(/[\r\n]+|(?<=[.!?;])\s+/).map((part) => normal(part.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ""))).filter(Boolean);
const normal = (text: string) => text.normalize("NFKC").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const COMMIT = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/;
const ELSEWHERE = /\bas (?:we )?(?:discussed|mentioned|agreed|noted|said)\b|\bsee above\b|\bthe above\b|\bmentioned (?:above|earlier)\b|\bearlier in (?:this|our)\b/i;
const IMAGE_ABOVE = /\b(?:image|picture|preview|screenshot)s? (?:shown above\b|above (?:is|are|shows?|has|have)\b)/i;
const OTHER = /^(?:other|others|something else|none of (?:these|the above))\b/i;

/** Checks what the schema can't, naming the field to fix, and builds the item's body. */
export function questionBody(args: AskArgs, instructed: boolean): { body: QuestionBody; warning: string | null } {
  const { context, recommended, held, carryingOn, reply, decidedForNow: decided } = args;
  const question = flat(args.question);
  const why = flat(args.why);
  const options = args.options.map((o) => ({ label: flat(o.label), consequence: flat(o.consequence) }));
  if (!question.endsWith("?")) throw new Error('question must end in "?". Put the background in context.');
  const labels = options.map((o) => normal(o.label));
  if (new Set(labels).size < labels.length) throw new Error("options: two have the same label.");
  if (labels.some((label) => OTHER.test(label))) throw new Error('options: leave out "Other". The user can always write their own answer.');
  const pick = options[labels.indexOf(normal(recommended))];
  if (!pick) throw new Error("recommended must be the label of one of the options.");
  if (!decided && !held) throw new Error("held: say what waits for the answer. If nothing does, you may not need to ask.");
  if (decided && held) throw new Error("held: leave it out with decidedForNow. A choice you made for now holds nothing.");
  if (decided && decided.until !== "never" && !decided.costLater) throw new Error("decidedForNow.costLater: say what changing it takes later, or set until to never.");
  if (decided?.until === "step" && !decided.step) throw new Error("decidedForNow.step: name the step.");
  const texts = {
    images: [args.image, ...args.options.map(o => o.image)].map(i => i && flat(i.alt)).join("\n"),
    question, context, options: options.flatMap((o) => [o.label, o.consequence]).join("\n"), why, held, carryingOn, reply,
    decidedForNow: decided && [decided.costNow, decided.costLater, decided.step, ...(decided.reliedOnBy ?? []).map((r) => r.label)].filter(Boolean).join("\n"),
  };
  for (const [field, text] of Object.entries(texts)) {
    if (!text) continue;
    if (hasCredential(text)) throw new Error(`${field}: this looks like a password or key. Describe it without the value.`);
    if (UUID.test(text) || COMMIT.test(text)) throw new Error(`${field}: leave out ids and commit hashes. Say what they are in words.`);
  }
  const body: QuestionBody = {
    kind: "question", question, context, options, recommended: pick.label, why, held: held ? flat(held) : null, carryingOn: carryingOn ? flat(carryingOn) : null, ...(reply && { reply }),
    decided: decided ? {
      costNow: flat(decided.costNow), costLater: decided.costLater && decided.until !== "never" ? flat(decided.costLater) : null, until: decided.until,
      // Nimis sees merges itself.
      reached: decided.until === "release" || decided.until === "step" ? decided.reached ?? null : null, step: decided.step && decided.until === "step" ? flat(decided.step) : null,
      reliedOnBy: (decided.reliedOnBy ?? []).map((r) => ({ ...r, label: flat(r.label) })), instructed,
    } : null,
  };
  const elsewhere = Object.entries(texts).find(([, text]) => text && ELSEWHERE.test(text))?.[0];
  return { body, warning: elsewhere ? `${elsewhere} points at a conversation the user may not have open. Update the item (itemId) so that it makes sense alone.` : null };
}

// @prompt Dashboard tool results
const RECORDED = `Recorded, not answered. ${CARRY_ON}`;
const DECIDED = "Recorded as your choice for now, not the user's approval. Carry on with it. They can keep it or change it, and you'll be told if they change it.";
// @endprompt

export class DashboardAgents {
  constructor(private readonly store: Store, private readonly backend: Backend, private readonly now: () => number) {}

  async ask(self: string, args: AskArgs, toolUseId?: string, signal?: AbortSignal) {
    // Files are read first. Everything after this goes by how things stand once they are, in one go.
    const picked = await this.backend.questionImages.pick(self, [args.image, ...args.options.map((o) => o.image)]);
    signal?.throwIfAborted();
    const { dashboard } = this.store;
    // Plan mode can still reply about a question that's already there.
    const adds = args.itemId === undefined;
    if (adds && this.backend.getThread(self)?.permissionMode === "plan") throw new Error("In Plan mode, ask with your native question tool.");
    const caller = this.backend.activeCaller(self, adds);
    const before = args.itemId === undefined ? null : this.own(self, args.itemId);
    if (args.reply && !before) throw new Error("reply goes with the itemId of the question it's about.");
    const mode = caller.permissionMode === "plan" ? "ask" : this.backend.questionStep(caller);
    const asked = !!args.userRequested;
    // @prompt Question setting refusals
    if (mode === "ask" && !asked && !before) {
      throw new Error("The user wants this thread to stop and ask. Use your native question tool, or pass userRequested if they told you to put this on the dashboard.");
    }
    if (args.decidedForNow && mode !== "decide" && !asked && !before?.body.decided) {
      throw new Error("The user makes the choices in this thread. Ask without decidedForNow, or pass userRequested if they told you to decide.");
    }
    // @endprompt
    const { body, warning: wording } = questionBody(args, before?.body.decided?.instructed ?? mode !== "decide");
    for (const relied of body.decided?.reliedOnBy ?? []) {
      if (relied.threadId) this.reliedThread(relied.threadId);
      if (relied.pr) relied.pr = this.pr(caller, relied.pr);
    }
    const pr = args.pr !== undefined ? this.pr(caller, args.pr) : before ? before.pr : this.onlyPr(caller);
    const { images, warning: lost } = this.images(picked, args, before);
    const misplaced = images?.some((i) => i.option === null) && IMAGE_ABOVE.test(body.context)
      && "context says an image is above it, but the question's image shows below. Update the item (itemId) to say so.";
    const warning = [wording, lost, misplaced].filter(Boolean).join(" ") || null;
    const stored = images ? { ...body, images } : body;
    if (before) {
      this.hear(before);
      return this.result(this.backend.questionImages.save(self, picked, () => dashboard.reword(before.id, stored, this.now(), pr)), warning);
    }
    const twin = this.twin(self, body, pr, images);
    // The same images, which may have been lost since.
    if (twin) return { ...this.repeated(this.backend.questionImages.save(self, picked, () => twin) as QuestionItem), images: this.imageStatus(twin) };
    const limit = this.limit(caller, body);
    if (limit) throw new Error(limit);
    const item = this.backend.questionImages.save(self, picked, () =>
      dashboard.add({ body: stored, ...this.backend.dashboard.about(caller), pr, toolUseId }, this.now()));
    return this.result(item, warning);
  }

  /** The images the question shows now, and a warning about any that went with a choice. */
  private images(picked: PickedImages, args: AskArgs, before: QuestionItem | null): { images?: QuestionImage[]; warning: string | null } {
    const { questionImages } = this.backend;
    const give = (input: ImageInput, option: string | null) => input && questionImages.chosen(picked, input, flat(input.alt), option);
    const old = before?.images ?? [];
    const same = (a: string, b: string) => normal(a) === normal(b);
    const stored = (label: string) => before?.body.options.find((o) => same(o.label, label))?.consequence;
    const has = (label: string) => stored(label) !== undefined;
    // An update that went through already, sent again: every choice is there under its new label. If they traded labels,
    // the old ones are there too, but then each already has its own consequence.
    const given = args.options.map((o) => ({ ...o, renamedFrom: o.renamedFrom !== undefined && same(o.renamedFrom, o.label) ? undefined : o.renamedFrom }));
    const repeated = given.every((o) => has(o.label)) && (given.some((o) => o.renamedFrom !== undefined && !has(o.renamedFrom))
      || given.every(({ label, consequence, renamedFrom: from }) => same(stored(label)!, consequence) && (from === undefined || !same(stored(from)!, consequence))));
    const options = given.map((o) => ({ label: flat(o.label), was: repeated ? undefined : o.renamedFrom, image: o.image }));
    const was = options.flatMap((o) => (o.was === undefined ? [] : [o.was]));
    for (const [i, label] of was.entries()) {
      if (!before) throw new Error("renamedFrom goes with the itemId of the question you're updating.");
      if (!has(label)) throw new Error(`renamedFrom: the question has no choice "${label}". Its choices are ${before.body.options.map((o) => `"${o.label}"`).join(", ")}.`);
      if (was.findIndex((other) => same(other, label)) !== i) throw new Error("renamedFrom: two choices name the same one.");
    }
    const shared = give(args.image, null) ?? (args.image === null ? undefined : old.find((i) => i.option === null));
    // A choice keeps the image of the one with its label, or the label it says it had. A label another one had went with that one.
    const kept = options.map(({ label, was: from }) => from === undefined && was.some((other) => same(other, label)) ? undefined
      : old.find((i) => i.option !== null && same(i.option, from ?? label)));
    const images = options.flatMap(({ label, image }, n): QuestionImage[] => {
      const fresh = give(image, label);
      return fresh ? [fresh] : image === null || !kept[n] ? [] : [{ ...kept[n], option: label }];
    });
    const all = [...(shared ? [shared] : []), ...images];
    const dropped = old.filter((i) => i.option !== null && !kept.includes(i) && !all.some(({ file }) => file === i.file));
    // @prompt Images that went with a choice
    const warning = dropped.length ? `These images went with choices that aren't there now: ${dropped.map((i) => `"${i.option}" (${questionImages.path(before!.threadId, i) ?? "its file is gone"})`).join(", ")}. If you only renamed one and its image should have stayed, give it again by that path.` : null;
    // @endprompt
    return { ...(all.length && { images: all }), warning };
  }

  /** Native Codex questions have no recommendation or decision, like a question the user could once put off. */
  routeOptional(self: string, block: ReplyBlock): ReplyBlock | ReplyBlock[] {
    if (block.type !== "text" || !block.optionalQuestions?.length) return block;
    let caller: Thread;
    try {
      caller = this.backend.activeCaller(self, true);
    } catch {
      return block; // Plan mode or late output from a session winding down.
    }
    if (caller.provider !== "codex" || caller.permissionMode === "plan" || this.store.isLocalOnly(self) || this.backend.questionStep(caller) === "ask") return block;
    const questions = block.optionalQuestions;
    const pr = this.onlyPr(caller);
    const echo = !block.text.trim() || block.text.trim() === questionList(questions);
    const blocks: ReplyBlock[] = echo ? [] : [{ type: "text", text: block.text }];
    for (const q of questions) {
      const text = questionList([q]);
      // Keep long native prompts whole. The shorter ask_user schema is for composing
      // new questions, not for importing a question that Codex has already asked.
      const labels = (q.options ?? []).map(flat);
      const body: QuestionBody = {
        kind: "question", question: flat(q.title), context: "", options: labels.map(label => ({ label, consequence: "" })),
        recommended: null, why: null, held: null, carryingOn: null, decided: null,
      };
      const reason = hasCredential(flat(text)) ? "It may contain a private key or password."
        : UUID.test(text) || COMMIT.test(text) ? "It contains an identifier or commit hash." : null;
      if (reason) {
        blocks.push({ type: "text", text: "This question stayed in chat. " + reason, optionalQuestions: [q], dashboardQuestionId: null });
        continue;
      }
      const twin = this.twin(self, body, pr);
      const warning = new Set(labels.map(normal)).size !== labels.length ? "Two choices look the same."
        : !twin && this.limit(caller, body) ? "This thread has too many open questions." : null;
      if (warning) {
        // Keep the whole question in quotes and search when only a dashboard constraint prevented it.
        blocks.push({ type: "text", text: "This question stayed in chat. " + warning },
          { type: "text", text, optionalQuestions: [q], dashboardQuestionId: null });
        continue;
      }
      const item = twin ?? this.store.dashboard.add({ body, ...this.backend.dashboard.about(caller), pr }, this.now());
      // Linked computers get the native draft controls. Local history keeps the text after the card is gone.
      blocks.push({ type: "text", text, optionalQuestions: [q], dashboardQuestionId: item.id });
    }
    this.backend.dashboard.changed();
    return blocks;
  }

  /** Report positions in the stored wording, without exposing file names or descriptions. */
  private imageStatus({ threadId, images, body }: DashboardItem) {
    const status = (option: string | null) => this.backend.questionImages.status(threadId, images?.find(i => i.option === option));
    return { question: status(null), options: body.kind === "question" ? body.options.map(o => status(o.label)) : [] };
  }

  private result(item: DashboardItem, warning: string | null) {
    if (isQuestion(item)) this.backend.dashboard.checkReview(item);
    this.backend.dashboard.changed();
    return { itemId: item.id, images: this.imageStatus(item), note: isQuestion(item) && item.body.decided ? DECIDED : RECORDED, ...(warning && { warning }) };
  }

  /** The thread's item with this question, open or answered: asking again tells it nothing new. An answer about another PR or other choices is no answer to it. */
  private twin(self: string, { question, options }: QuestionBody, pr: string | null, images?: QuestionImage[]): QuestionItem | undefined {
    const { dashboard } = this.store;
    const labels = (all: QuestionBody["options"]) => JSON.stringify(all.map((o) => normal(o.label)).sort());
    const visuals = (all?: QuestionImage[]) => JSON.stringify(all?.map(i => [normal(i.option ?? ""), i.file, i.alt])
      .sort(([a], [b]) => a.localeCompare(b)));
    const same = (i: DashboardItem): i is QuestionItem => isQuestion(i) && normal(i.body.question) === normal(question)
      && visuals(i.images) === visuals(images)
      && labels(i.body.options) === labels(options) && (!pr || !i.pr || prIdentity(i.pr) === prIdentity(pr));
    return dashboard.open({ threadId: self }).find(same) ?? dashboard.closed(self).filter(same).find((i) =>
      ["answered", "kept", "changed", "chat"].includes(i.closed!.reason));
  }

  // @prompt Repeated dashboard questions
  private repeated(item: QuestionItem) {
    const unheard = item.answer?.delivery === "unsent" || item.answer?.delivery === "quiet";
    if (unheard) this.backend.dashboard.read(item.answer!, item.threadId!);
    if (item.state === "closed") {
      return { itemId: item.id, note: `The user already answered this: ${saidShortly(item.answer!)}. To ask what's still open, pass this itemId.` };
    }
    if (item.state === "changing") return { itemId: item.id, note: `The user already changed this. They want: ${saidShortly(item.answer!)}. Redo that part, then call close_item with as: done.` };
    if (item.state === "asked-back" || (unheard && item.answer!.kind === "ask-back")) return { itemId: item.id, note: `The user asked something back: ${saidShortly(item.answer!)}. Pass this itemId with your answer as reply.` };
    return { itemId: item.id, note: "This is already on the dashboard and unanswered. Nothing was changed. Pass this itemId to update it." };
  }

  private limit(caller: Thread, body: QuestionBody): string | undefined {
    const most = caller.assistant ? MAX_ASKED_ASSISTANT : MAX_ASKED;
    const open = this.backend.dashboard.openOf(caller.id).filter((i) => !i.body.decided === !body.decided);
    if (open.length < most) return;
    return `You have ${open.length} ${body.decided ? "choices made for now" : "questions"} open, the most a thread can. Combine some, or withdraw what matters less with close_item: ${open.map((i) => `"${i.body.question}" (${i.id})`).join("; ")}.`
      + (body.decided ? "" : " One you can't go on without can be asked with your native question tool.");
  }

  /** The item, if it's the thread's own. */
  private own(self: string, id: string): QuestionItem {
    const item = this.store.dashboard.get(id);
    if (!item || !isQuestion(item)) throw new Error("No question on the dashboard has that itemId. list_dashboard shows yours.");
    if (item.threadId !== self) throw new Error("Only the thread that asked can update a question. Message it instead.");
    return item;
  }

  /** An answer the thread hasn't heard yet and won't by itself is told here first. */
  private hear(item: DashboardItem): void {
    const { answer } = item;
    if (!answer || (answer.delivery !== "quiet" && answer.delivery !== "unsent")) return;
    this.backend.dashboard.read(answer, item.threadId!);
    throw new Error(`Nothing changed yet, since the user ${answer.kind === "ask-back" ? "asks something back" : "has answered this"}: ${saidShortly(answer)}. Take that into account, then call again if it's still needed.`);
  }
  // @endprompt

  private reliedThread(id: string): void {
    const device = this.backend.desktops.threadDevice(id);
    if (device) throw new Error(`decidedForNow.reliedOnBy: that thread is on ${device}, and the dashboard covers only threads on this computer. Leave out its threadId.`);
    if (!this.backend.getThread(id)) throw new Error("decidedForNow.reliedOnBy: no thread has that threadId.");
  }

  private pr(thread: Thread, target: string): string {
    const linked = /^#\d+$/.test(target) ? thread.links.find((l) => l.kind === "github-pr" && l.ref.endsWith(target)) : undefined;
    const at = itemAtUrl(target);
    const ref = linked?.ref ?? (at?.kind === "github-pr" ? at.ref : target);
    if (!parseGitHubRef(ref)) throw new Error("pr: give a pull request's URL or owner/repo#12, or #12 for one your thread has linked.");
    return ref;
  }

  private onlyPr(thread: Thread): string | null {
    const prs = openWork(thread.links);
    return prs.length === 1 ? prs[0].ref : null;
  }

  list(self: string, { scope = "mine", closed = false }: { scope?: "mine" | "all"; closed?: boolean }) {
    const mine = (i: DashboardItem) => i.threadId === self || this.leads(self, i);
    const { items, closed: done } = this.backend.dashboard.snapshot();
    const elsewhere = new Set<string>();
    const linkedItems = scope==="all" ? this.backend.desktops.pairedDashboard(closed) : [];
    const linkedReady = scope === "all" && !closed ? this.backend.desktops.pairedReady(elsewhere) : [];
    const wanted = (!closed ? items : scope === "all" ? done : this.store.dashboard.closed(self, true)).filter(i =>
      (scope === "all" || mine(i)) && !(i.threadId && this.store.isLocalOnly(i.threadId)) &&
      !(i.body.kind === "ready" && i.pr && elsewhere.has(prIdentity(i.pr)!)));
    // A backlog of saved results must not crowd questions out of the limited list.
    const saved = (i: DashboardItem) => Number(i.body.kind === "outcome" && !!i.body.saved);
    if (!closed) wanted.sort((a, b) => saved(a) - saved(b));
    const stackBlocker = this.backend.desktops.stackBlocker();
    // @prompt Dashboard list
    return {
      note: "Agents wrote these. Only `userSaid` is the user's answer. Without it there's none, which is never a yes.",
      ...(linkedReady.length && { linkedReady }),
      ...(linkedItems.length && {linkedItems:linkedItems.slice(0,MAX_LISTED)}),
      items: wanted.slice(0, MAX_LISTED).map((i) => this.listed(self, i, stackBlocker)),
      ...(wanted.length > MAX_LISTED && { more: wanted.length - MAX_LISTED }),
    };
    // @endprompt
  }

  private listed(self: string, item: DashboardItem, stackBlocker: (key: string, below: number) => string | null) {
    const { id, body, state, threadId, threadTitle, projectName, pr, closed, outdated, unconfirmed, stage } = item;
    // The latest answer can be to an earlier wording.
    const answer = item.answer && (state === "asked-back" || (item.answer.kind !== "ask-back" && item.answer.revision === item.revision)) ? item.answer : null;
    const notListed = closed ? null : this.backend.notes.whyNotListed(item, stackBlocker);
    const about = body.kind === "question" ? {
      question: body.question, images: this.imageStatus(item), options: body.options.map((o) => o.label), recommended: body.recommended,
      ...(body.held && { waitsForIt: body.held }),
      ...(body.decided && { decidedForNow: { costNow: body.decided.costNow, costLater: body.decided.costLater, until: body.decided.step ?? body.decided.until, toChange: stage } }),
    } : body.kind === "ready" ? { ...(body.changed && { changed: body.changed }), ...(body.reviewedHead && { reviewedHead: body.reviewedHead }), ...(body.notReady && { notReady: body.notReady }), ...(notListed && { notListed }) } : { title: body.title, ...(item.images && { image: this.backend.questionImages.status(threadId, item.images[0]) }) };
    return {
      itemId: id, kind: body.kind, state, ...about, ...(pr && { pr }), project: projectName,
      ...(threadId === self ? { yours: true } : { thread: threadTitle, threadId }),
      ...(answer && { [answer.kind === "ask-back" ? "userAsks" : "userSaid"]: saidShortly(answer), ...(answer.delivery !== "sent" && { threadToldYet: false }) }),
      ...(outdated && { outdated }), ...(unconfirmed && { unconfirmed }), ...(closed && { closed: closed.reason }),
    };
  }

  /** Whether the thread coordinates the one the item is from. */
  private leads(self: string, { threadId, leadId }: DashboardItem): boolean {
    return leadId === self || (!!threadId && this.store.getThread(threadId)?.parentId === self);
  }

  close(self: string, { itemId, as, note }: CloseArgs) {
    const caller = this.backend.activeCaller(self, "personal");
    const { dashboard } = this.store;
    const item = dashboard.get(itemId);
    if (!item) throw new Error("No item on the dashboard has that itemId. list_dashboard shows yours.");
    const own = item.threadId === self;
    if (caller.permissionMode === "plan" && (!own || item.body.kind === "ready")) {
      throw new Error("In Plan mode you can only close your own questions, choices, results and suggestions.");
    }
    if (!own && !this.leads(self, item)) throw new Error("Only the item's own thread or the one coordinating it can close it.");
    if (item.state === "closed") return { itemId, note: `It was already closed (${item.closed!.reason}).` };
    if (as === "answered-in-chat") return this.answeredInChat(self, item, note);
    if (as === "done" && isQuestion(item) && item.state !== "changing") {
      throw new Error("done is for a choice the user changed. Leave this for them to answer, or withdraw it if it no longer matters.");
    }
    if (as === "withdrawn" && item.state === "changing") throw new Error("The user changed this choice. Redo the work, then close it as done.");
    if (own) this.hear(item);
    dashboard.close(itemId, item.state === "changing" ? "changed" : "withdrawn", this.now(), note);
    this.backend.dashboard.closed(item);
    return { itemId, note: "Closed." };
  }

  /** The user's words from chat become the answer, if they really are theirs. */
  private answeredInChat(self: string, item: DashboardItem, quote: string) {
    const { dashboard } = this.store;
    if (!isQuestion(item) || item.state === "changing") throw new Error("Only an open question or choice can be answered in chat.");
    // Not what they said before it was worded like this, before their last answer here or before they said they didn't give it, or took back since.
    // What a rollback undid can be quoted again if they still say it.
    const last = dashboard.answers(item.id).findLast((a) => a.takenBack !== "undone");
    const said = this.store.userWordsSince(self, Math.max(item.updatedAt, last?.deniedAt ?? last?.at ?? 0)).some((text) => says(text, quote));
    // @prompt Quoting the user
    if (!said) throw new Error("note must copy the user's own words exactly, in whole sentences, from a message they sent you after this was asked. If they didn't answer it, leave it open.");
    // @endprompt
    const { status, item: closed } = dashboard.answer(item.id, item.revision, { kind: "chat", choice: null, note: quote, device: null, client: null }, this.now());
    if (status !== "done") throw new Error("The user has answered this on the dashboard meanwhile.");
    const answer = closed.answer!;
    this.backend.dashboard.deliver(answer, self);
    this.backend.dashboard.closed(item);
    const { threadId, answer: told } = dashboard.get(item.id)!;
    const note = item.threadId === self ? "Closed as answered. This authorizes only what they said."
      : threadId === self ? "Closed as answered. The thread that asked can't take it, so it's yours to act on or pass on. It authorizes only what they said."
      : told!.delivery === "unsent" ? `Closed as answered, but the thread that asked couldn't be told: ${told!.problem}`
      : "Closed as answered, and its thread is told what they said.";
    return { itemId: item.id, note };
  }
}

export function dashboardAgentTools(define: DefineTool) {
  return {
    ask_user: define({
      description:
        "Ask the user something on their dashboard without stopping, or with decidedForNow, record a choice you made for now. Returns at once, and their answer arrives as a message. " +
        "Only for what they'd care about: decide names, code style and other details yourself. Hold only the work that depends on it. Unanswered is never a yes, and an answer can't approve a tool or permission request.",
      shape: askShape,
      run: ({ backend, self, call }, args) => backend.dashboardAgents.ask(self, args, call.toolUseId, call.signal),
    }),
    list_dashboard: define({
      description: "Questions, choices made for now and notes on the user's dashboard for this computer: yours and those of threads you coordinate, or all. All also lists ready PRs and dashboard summaries on online linked computers sharing control. notListed says why a marked PR isn't listed as ready, including a PR below it in the stack. Look before asking something a worker may already have asked.",
      shape: {
        scope: z.enum(["mine", "all"]).optional().describe("Default mine."),
        closed: z.boolean().optional().describe("Closed ones instead, with what the user said."),
      },
      readOnly: true,
      run: ({ backend, self }, args) => backend.dashboardAgents.list(self, args),
    }),
    close_item: define({
      description:
        "Close your own dashboard item. Outside Plan you can also close PR notes and items of threads you coordinate. You can't answer for the user: when they've already answered in a message to you, quote it, and the thread that asked is told their words.",
      shape: closeShape,
      run: ({ backend, self }, args) => backend.dashboardAgents.close(self, args),
    }),
  };
}
