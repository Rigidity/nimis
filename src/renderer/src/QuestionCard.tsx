import { CircleCheck, CircleHelp, CircleMinus, Clock, TriangleAlert, Undo2, ZoomIn, type LucideIcon } from "lucide-react";
import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { QuestionImage } from "@shared/dashboard";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { answerTitle, beingChanged, cardAction, costText, type CardAnswer, type CardItem, type CardState, openCard, picksIn, readCardDraft, saveCardDraft, shownAnswer, versionsRead } from "./cardAnswer";
import { drafts, itemDraftKey, useDraft } from "./drafts";
import { showError } from "./errors";
import { OptionCard, QUESTION_BOX, QUESTION_CHOICES, QuestionHeading, replyHint, unpicks } from "./Question";
import { ReplyField } from "./ReplyField";
import { TONE } from "./status";
import { timeAgo, useMinuteTick } from "./time";
import { useImageUrl } from "./ToolImages";
import { focusAtEnd } from "./typeToFocus";

/**
 * What a card's controls do. A failure throws. `answer` resolves to whether it was sent:
 * false when someone else answered first or the agent reworded it, which the card then shows.
 */
export interface CardActions {
  /** `replaces` is the answer it changes. */
  answer: (item: CardItem, answer: { choice: string | null; note: string }, replaces?: string) => Promise<boolean>;
  /** Tries again to send an answer the thread didn't get. */
  resend: (item: CardItem) => Promise<unknown>;
  /** Starts a thread with an answer its own thread can't get. */
  start: (item: CardItem) => Promise<unknown>;
  /** Opens again an item that was closed without the user answering it on a card. */
  reopen: (item: CardItem) => Promise<unknown>;
  /** Puts away an answer that wasn't sent, or a change the thread never confirmed. */
  dismiss: (item: CardItem) => Promise<unknown>;
  /** Not given in the thread itself. */
  openThread?: (threadId: string) => void;
}

const SMALL_BADGE = "rounded px-1.5 py-px text-[11px]";

/** Runs one request at a time, and shows why one failed. `run` returns what it resolved to. */
function useSending() {
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const run = async <T,>(request: () => Promise<T>): Promise<T | undefined> => {
    if (busy.current) return undefined;
    busy.current = true;
    setSending(true);
    try {
      return await request();
    } catch (error) {
      showError(error);
      return undefined;
    } finally {
      busy.current = false;
      setSending(false);
    }
  };
  // Not `disabled`, which would drop the focus from the button just pressed. `run` ignores further presses.
  return { sending, run, busy: { "aria-disabled": sending || undefined, className: "pointer-coarse:h-11 aria-disabled:opacity-50" } };
}

/** Set while React replaces a card that had the focus, for what's shown in the same update to take. `writing`: whether it was in the item's text. */
let focusLeft: { itemId: string; writing: boolean } | null = null;

/**
 * Notes when an element goes while it has the focus. A row's button or a sent card would otherwise leave it on nothing.
 * `sent`: whether it goes because the user sent it, as Safari doesn't focus a button that's pressed.
 */
function useLeavesFocus<T extends HTMLElement>(itemId: string, sent?: RefObject<boolean>) {
  const element = useRef<T>(null);
  useLayoutEffect(() => {
    const mounted = element.current;
    // Runs before the element is taken out of the page, while it can still have the focus.
    return () => {
      const focused = document.activeElement;
      if (!mounted?.contains(focused) && !(sent?.current && focused === document.body)) return;
      focusLeft = { itemId, writing: focused instanceof HTMLTextAreaElement };
      queueMicrotask(() => { focusLeft = null; });
    };
  }, []);
  return element;
}

/**
 * A question waiting for the user, or a choice an agent made for now, with everything needed to answer
 * it, laid out like a question that stops its thread (see QuestionForm). `who` asked, left out under a line that
 * already says so and asks the question. `onDone` is for answering one that's no longer open, once that's sent or cancelled.
 */
export function QuestionCard({ item, actions, who, onDone, store = drafts }: {
  item: CardItem;
  actions: Pick<CardActions, "answer">;
  store?: typeof drafts;
  who?: string;
  onDone?: () => void;
}) {
  useMinuteTick();
  const id = useId();
  const submitted = useRef(false);
  const form = useLeavesFocus<HTMLFormElement>(item.id, submitted);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [raw] = useDraft(itemDraftKey(item.id), store);
  // What was sent before. A question back isn't an answer to start from.
  const sent = "answer" in item.state ? item.state.answer : undefined;
  const earlier = sent?.kind === "ask-back" ? undefined : sent;
  // A draft remembers its own.
  const [read, setRead] = useState(() => {
    if (!versionsRead.has(item.id)) versionsRead.set(item.id, item.revision);
    return versionsRead.get(item.id)!;
  });
  const saved = readCardDraft(raw, item, earlier);
  const draft = { ...saved, ...(!raw && { revision: read }) };
  const reworded = draft.revision !== item.revision;
  const { sending, run, busy } = useSending();
  const action = cardAction(item, draft, earlier);
  const { body } = item;
  const { decided } = body;

  useLayoutEffect(() => {
    if (!focusLeft) return;
    if (focusLeft.writing && focusLeft.itemId === item.id && field.current) focusAtEnd(field.current);
    else heading.current?.focus();
    focusLeft = null;
  }, []);

  const change = (next: Partial<typeof draft>) => saveCardDraft(item, { ...draft, ...next }, earlier, store);
  /** Writing goes on through a change of wording. Only this, or picking one of the new choices, takes it as read. */
  const accept = (next: Partial<typeof draft> = {}) => {
    versionsRead.set(item.id, item.revision);
    setRead(item.revision);
    change({ ...next, revision: item.revision });
  };
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!action.ready) return;
    const done = await run(async () => {
      submitted.current = true;
      try {
        return submitted.current = await actions.answer(item, action.answer, sent?.id);
      } catch (error) {
        submitted.current = false;
        throw error;
      }
    });
    // The row may have reopened and saved a new draft while the owner was answering.
    if (done && store.get(itemDraftKey(item.id)) === raw) finish();
  };
  const finish = () => {
    store.set(itemDraftKey(item.id), "");
    versionsRead.delete(item.id);
    onDone?.();
  };

  // None shows as picked before a new version is read, so that picking any of its choices says it was.
  const picked = reworded ? [] : draft.picked;
  return (
    <form ref={form} aria-labelledby={`${id}-question`} className={cn(QUESTION_BOX, "min-w-0 wrap-anywhere", !who && "border-t-0")} onSubmit={(e) => void submit(e)}>
      {(who || onDone) && <QuestionHeading>
        <span className="min-w-0 flex-1">{onDone ? "Changing your answer" : decided ? `${who} chose this for now` : `${who} has a question`}</span>
        {who && <span className="text-xs font-normal text-muted-foreground">{timeAgo(item.createdAt)}</span>}
        {onDone && <Button type="button" size="xs" variant="ghost" {...busy} onClick={finish}>Cancel</Button>}
      </QuestionHeading>}
      {/* Takes the focus even where it isn't shown. */}
      <h3 ref={heading} id={`${id}-question`} tabIndex={-1} className={who ? "text-sm" : "sr-only"}>{body.question}</h3>
      {body.context && <p className={cn("text-sm whitespace-pre-wrap text-muted-foreground", who && "-mt-2")}>{body.context}</p>}
      {preview(item, null)}
      {item.outdated && <Notice icon={Clock} tone={TONE.warning.text} says="May be out of date:">{item.outdated}</Notice>}
      <div role="status" className={cn(!reworded && "sr-only")}>
        {reworded && (
          <div className={cn("flex flex-wrap items-center gap-2 rounded-md px-3 py-2 text-sm", TONE.info.badge)}>
            <span className="min-w-0 flex-1">The agent changed this question since you read it. This is the new version{draft.note ? ", and what you wrote is still here" : ""}.</span>
            <Button type="button" size="xs" variant="outline" className="text-foreground pointer-coarse:h-9" onClick={() => { accept(); heading.current?.focus(); }}>I’ve read it</Button>
          </div>
        )}
      </div>
      {item.reply && (
        <dl className="flex flex-col gap-0.5 rounded-md border px-3 py-2 text-[13px]">
          <dt className="text-muted-foreground">{item.reply.asked ? "You said: " + item.reply.asked : "Reply from the agent"}</dt>
          <dd className="whitespace-pre-wrap">{item.reply.answer ?? "The agent stopped without answering that. You can still answer."}</dd>
        </dl>
      )}
      {body.options.length > 0 && <Options item={item} earlier={earlier} picked={picked} questionId={`${id}-question`} disabled={sending} onPick={(labels) => accept({ picked: labels })} />}
      {body.why && (
        <p className="text-[13px] text-muted-foreground">
          <span className="font-medium text-foreground">{decided || !body.recommended ? "Why:" : `Why “${body.recommended}”:`}</span> {body.why}
        </p>
      )}
      {(body.held || body.carryingOn || !!decided?.reliedOnBy.length) && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px] [&_dt]:text-muted-foreground">
          {body.held && <><dt>Held until you answer</dt><dd>{body.held}</dd></>}
          {body.carryingOn && <><dt>Carrying on</dt><dd>{body.carryingOn}</dd></>}
          {!!decided?.reliedOnBy.length && <><dt>Relies on it</dt><dd>{decided.reliedOnBy.map((r) => r.label).join(", ")}</dd></>}
        </dl>
      )}
      {decided?.instructed && <p className="text-[13px] text-muted-foreground">The agent says you told it to decide this.</p>}
      {decided && <Cost stage={item.stage} text={costText({ stage: item.stage, pr: item.pr, decided })} />}
      <ReplyField
        field={field}
        label={`Reply to: ${body.question}`}
        placeholder={replyHint(body.options.length > 0, picked.length > 0)}
        className="bg-background"
        value={draft.note}
        onChange={(note) => change({ note })}
        onSend={() => void submit()}
        ready={action.ready}
        busy={sending}
      />
    </form>
  );
}

function preview({ images, threadId }: CardItem, option: string | null) {
  const image = images?.find(i => i.option === option);
  return image && <ImagePreview key={`${threadId}/${image.file}`} image={image} threadId={threadId} />;
}

/** An image on a dashboard item, which enlarges. With `shown`, it is elsewhere, so this only says if there's a problem with it. */
export function ImagePreview({ image: { file, alt, option }, threadId, shown = false }: { image: QuestionImage; threadId: string | null; shown?: boolean }) {
  const url = useImageUrl({ kind: "file", threadId: threadId ?? "", name: file });
  const [broken, setBroken] = useState(false);
  const [actual, setActual] = useState(false);
  const size = option
    ? "mb-2 mr-2 max-sm:ml-2 max-sm:self-stretch sm:mt-2 sm:w-[31%] sm:self-center"
    : "self-start max-sm:w-full sm:max-w-[min(80%,36rem)]";
  if (!threadId || url === null || broken) return (
    <span className={cn(size, "text-xs text-muted-foreground")}>Image unavailable. {alt}</span>
  );
  if (shown) return null;
  if (!url) return <span role="status" className={cn(size, "h-14 rounded-md bg-muted")}><span className="sr-only">Loading image. {alt}</span></span>;
  return (
    <Dialog onOpenChange={open => { if (!open) setActual(false); }}>
      <DialogTrigger asChild>
        <button type="button" aria-label={`Enlarge ${option ? `${option} ` : ""}image: ${alt}`}
          className={cn(size, "relative min-h-11 min-w-11 cursor-zoom-in overflow-hidden rounded-md border bg-muted hover:border-ring focus-visible:ring-2 focus-visible:ring-ring")}>
          <img src={url} alt={alt} onError={() => setBroken(true)} className={cn("mx-auto object-contain max-sm:w-full max-sm:max-h-64", option ? "sm:max-h-20" : "sm:max-h-28")} />
          <ZoomIn aria-hidden className="absolute right-0.5 bottom-0.5 size-4 rounded-sm bg-background/90 p-0.5" />
        </button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} aria-describedby={undefined}
        className={cn("max-h-[94dvh] w-[94vw] max-w-[94vw] grid-cols-1 gap-2 overflow-auto p-2", option ? "sm:max-w-md" : "sm:max-w-5xl")}>
        <div className="flex flex-wrap items-center justify-between gap-2 pl-2">
          <DialogTitle className="text-sm wrap-anywhere">{option ?? "Image"}</DialogTitle>
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11"
              onClick={() => setActual(!actual)}>{actual ? "Fit" : "Actual size"}</Button>
            <DialogClose asChild><Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11">Close</Button></DialogClose>
          </div>
        </div>
        <div className="max-h-[70dvh] w-full min-w-0 overflow-auto" tabIndex={actual ? 0 : undefined}>
          <img src={url} alt={alt} className={cn("mx-auto rounded object-contain", actual ? "max-w-none" : "max-h-[70dvh] w-full")} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The choices with what each means: one of them, or any where the question takes several. */
function Options({ item, earlier, picked, questionId, disabled, onPick }: {
  item: CardItem;
  earlier?: CardAnswer;
  picked: string[];
  questionId: string;
  disabled: boolean;
  onPick: (labels: string[]) => void;
}) {
  const id = useId();
  const { body } = item;
  const { decided } = body;
  const before = earlier ? picksIn(body, earlier.choice) : [];
  // With previews between radios, tab directly to the selected or first radio.
  // Otherwise Shift+Tab from an earlier preview re-enters the group at the selection.
  const illustrated = item.images?.some(i => i.option);
  const rows = body.options.map(({ label, consequence }, i) => {
    const on = picked.includes(label);
    const control = {
      ...(illustrated && !body.multiSelect && { tabIndex: on || (!picked.length && i === 0) ? 0 : -1 }),
      "aria-labelledby": `${id}-${i}`, "aria-describedby": consequence ? `${id}-${i}-means` : undefined, className: "mt-0.5 bg-background" };
    const badges = <>
      {label === body.recommended && (
        <Badge className={cn(SMALL_BADGE, decided ? TONE.info.badge : TONE.success.badge)}>{decided ? "Chosen for now" : "Recommended"}</Badge>
      )}
      {before.includes(label) && <Badge variant="outline" className={SMALL_BADGE}>Your answer</Badge>}
    </>;
    return (
      <OptionCard key={label} option={{ label, description: consequence }} on={on} id={`${id}-${i}`} badges={badges} preview={preview(item, label)}>
        {body.multiSelect
          ? <Checkbox {...control} checked={on} disabled={disabled} onCheckedChange={(checked) => onPick(checked === true ? [...picked, label] : picked.filter((l) => l !== label))} />
          : <RadioGroupItem {...control} value={label} {...unpicks(on, () => onPick([]))} />}
      </OptionCard>
    );
  });
  // A sidebar can leave two illustrated choices too narrow even at tablet widths.
  const layout = illustrated ? "grid gap-1.5 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))]" : QUESTION_CHOICES;
  const box = { "aria-labelledby": questionId, className: layout, ...(illustrated && !body.multiSelect && { tabIndex: -1 }) };
  return body.multiSelect ? (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Pick any</span>
      <div role="group" {...box}>{rows}</div>
    </div>
  ) : <RadioGroup {...box} disabled={disabled} value={picked[0] ?? ""} onValueChange={(label) => onPick([label])}>{rows}</RadioGroup>;
}

/** `says` is what matters in it, in its `tone`. */
function Notice({ icon: Icon, tone, says, children }: { icon: LucideIcon; tone: string; says: string; children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-[13px] text-muted-foreground">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", tone)} />
      <span className="min-w-0"><span className={tone}>{says}</span> {children}</span>
    </p>
  );
}

function Cost({ stage, text }: { stage: CardItem["stage"]; text: string }) {
  if (stage === "soon" || stage === "hard") {
    const [tone, says] = stage === "soon" ? [TONE.warning.text, "Changing this gets harder soon."] : ["", "Harder to change now."];
    return <Notice icon={TriangleAlert} tone={tone} says={says}>{text}</Notice>;
  }
  return <Notice icon={Undo2} tone={TONE.success.text} says="Cheap to change.">{text}</Notice>;
}

type Outcome = { icon: LucideIcon; tone: string; title: string; note?: string | null; status?: string; warning?: string };

/** What an answered card says, by what became of its item. */
export function outcome(state: Exclude<CardState, { is: "open" }>): Outcome {
  switch (state.is) {
    case "in-chat": return { icon: CircleCheck, tone: TONE.success.text, title: "Answered in the chat", note: state.quote && `“${state.quote}”` };
    case "withdrawn": return { icon: CircleCheck, tone: "text-muted-foreground", title: "No longer needed", note: state.reason };
    case "unanswered": return state.reason === "settled"
      ? { icon: CircleHelp, tone: "text-muted-foreground", title: "Not answered", status: "Its thread was settled." }
      : { icon: CircleHelp, tone: "text-muted-foreground", title: "Decided for you, not reviewed" };
  }
  const { answer } = state;
  const by = answer.elsewhere ? ` on ${answer.elsewhere}` : "";
  const said = state.is === "asked-back" ? { title: "You asked the agent", note: answer.note } : { title: answerTitle(answer), note: answer.choice === null ? null : answer.note };
  if (state.is === "put-away" && (answer.delivery === "unsent" || answer.kind === "change")) {
    return { ...said, icon: CircleMinus, tone: "text-muted-foreground", status: answer.delivery === "unsent" ? "Put away. It wasn’t sent." : "Put away. The thread never said it made this change." };
  }
  if (answer.delivery === "unsent") return { ...said, icon: TriangleAlert, tone: TONE.warning.text, warning: `Not sent. ${answer.problem ?? ""}`.trim() };
  if (answer.delivery === "saved") return { ...said, icon: Clock, tone: TONE.info.text, status: "Will be sent when you resume the thread." };
  if (answer.delivery === "queued") return { ...said, icon: Clock, tone: TONE.info.text, status: "In the thread’s queue." };
  switch (state.is) {
    case "asked-back": return { ...said, icon: CircleHelp, tone: TONE.info.text, status: `Asked${by}. The agent will answer here and ask again.` };
    case "changing": return state.unconfirmed
      ? { ...said, icon: TriangleAlert, tone: TONE.warning.text, warning: "The thread finished without saying it made this change." }
      : { ...said, icon: Clock, tone: TONE.info.text, status: answer.choice === null ? `Sent${by}. The agent will change it or answer here.` : `Being changed${by && `, asked for${by}`}` };
    case "changed": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: "Changed" };
    case "kept": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: `Kept${by}` };
    case "put-away":
    case "answered": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: by ? `Already answered${by}` : undefined };
  }
}

/** What became of an item, and what can be done about it. `onChange` opens its question again, to answer it differently. `listed`: under a line that has the question and an icon. */
export function AnsweredCard({ item, actions, onChange, listed }: { item: CardItem; actions: CardActions; onChange: () => void; listed?: boolean }) {
  const { run, busy } = useSending();
  const id = useId();
  const card = useLeavesFocus<HTMLDivElement>(item.id);
  const [raw] = useDraft(itemDraftKey(item.id));
  useLayoutEffect(() => {
    // Leaves it set: a question that opens in the same update is where the user goes next.
    if (focusLeft) card.current?.focus();
  }, []);
  const { state, body } = item;
  if (state.is === "open") return null;
  const { icon: Icon, tone, title, note, status, warning } = outcome(state);
  const button = (label: string, act: () => void) => (
    <Button type="button" size="sm" variant="outline" {...busy} aria-label={`${label}: ${body.question}`} onClick={act}>{label}</Button>
  );
  const written = raw && readCardDraft(raw, item).note.trim();
  const unsent = "answer" in state && state.answer.delivery === "unsent";
  // What was asked back still needs an answer.
  const givenUp = state.is === "changing" ? state.unconfirmed || unsent : unsent && state.is !== "asked-back" && state.is !== "put-away";
  return (
    <div ref={card} tabIndex={-1} role="group" aria-label={body.question} aria-describedby={id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-3 text-[13px] wrap-anywhere">
      {!listed && <Icon aria-hidden className={cn("size-4.5 shrink-0", tone)} />}
      <div id={id} className="flex min-w-40 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium whitespace-pre-wrap">{title}</span>
        {note && <span className="whitespace-pre-wrap text-foreground/85">{note}</span>}
        {!listed && <span className="text-muted-foreground">{body.question}</span>}
        {status && <span className="text-muted-foreground">{status}</span>}
        {warning && <span className="text-warning">{warning}</span>}
        {raw && <span className="text-info">What you started here wasn’t sent{written ? `: “${written}”` : "."}</span>}
      </div>
      <div className={cn("flex flex-wrap items-center gap-2 max-md:w-full", !listed && "max-md:pl-7.5")}>
        {unsent && item.threadId && button("Send", () => void run(() => actions.resend(item)).then(() => card.current?.focus()))}
        {unsent && item.projectId && button("Start a thread for this", () => void run(() => actions.start(item)))}
        {givenUp && button("Put away", () => void run(() => actions.dismiss(item)))}
        {state.is === "in-chat" && button("Undo", () => void run(() => actions.reopen(item)))}
        {state.is === "unanswered" && state.reason === "settled" && button("Bring back", () => void run(() => actions.reopen(item)))}
        {raw && button("Discard mine", () => { drafts.set(itemDraftKey(item.id), ""); card.current?.focus(); })}
        {state.is === "unanswered" && state.reason === "unreviewed" && button("Change", onChange)}
        {"answer" in state && button(state.is === "asked-back" ? "Answer now" : "Change", onChange)}
      </div>
    </div>
  );
}

/** One item wherever it's shown: its question while it's open or being changed, else what became of it. `who` is as in QuestionCard. */
export function ItemCard({ item, actions, who }: { item: CardItem; actions: CardActions; who?: string }) {
  const [changing, setChanging] = useDraft(item.id, beingChanged);
  const { state } = item;
  const shown = shownAnswer(state);
  // If another device replaces the answer being changed, or the agent asks again meanwhile, that shows instead.
  useLayoutEffect(() => {
    if (changing && changing !== shown) setChanging("");
  });
  if (state.is === "open") return <QuestionCard key="open" item={item} actions={actions} who={who} />;
  if (changing === shown) return <QuestionCard key="change" item={item} actions={actions} who={who} onDone={() => setChanging("")} />;
  return <AnsweredCard item={item} actions={actions} listed={!who} onChange={() => setChanging(shown)} />;
}

/**
 * Which of a section's questions is open, given their ids in the order they're listed and where the
 * choice is kept: null for the first, "" once the user closed it. When the open one goes, because it
 * was answered here or on another device, the next one opens.
 */
export function useOpenCard(ids: readonly string[], [picked, setPicked]: readonly [string | null, (id: string | null) => void]): string | null {
  const before = useRef(ids);
  const open = picked === "" ? "" : openCard(ids, before.current, picked);
  useLayoutEffect(() => {
    before.current = ids;
    if (open !== picked) setPicked(open);
  });
  return open;
}
