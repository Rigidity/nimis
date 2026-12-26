import { ChevronDown, ChevronRight, CircleCheck, CircleHelp, CircleMinus, Clock, LoaderCircle, MoreHorizontal, Pause, PencilLine, TriangleAlert, Undo2, type LucideIcon } from "lucide-react";
import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { answerTitle, beingChanged, cardAction, changedSinceRead, costText, type CardAnswer, type CardItem, type CardState, cheapToKeep, openCard, picksIn, readCardDraft, saveCardDraft, shownAnswer, versionsRead } from "./cardAnswer";
import { useDraftsOf } from "./dashboardItems";
import { drafts, itemDraftKey, useDraft } from "./drafts";
import { showError } from "./errors";
import { TONE } from "./status";
import { timeAgo, useMinuteTick } from "./time";
import { focusAtEnd } from "./typeToFocus";

/**
 * What a card's controls do. A failure throws. `answer` and `askBack` resolve to whether it was sent:
 * false when someone else answered first or the agent reworded it, which the card then shows.
 */
export interface CardActions {
  /** `replaces` is the answer it changes. */
  answer: (item: CardItem, answer: { choice: string | null; note: string }, replaces?: string) => Promise<boolean>;
  /** Keeps several choices as they are. */
  keep: (items: CardItem[]) => Promise<unknown>;
  askBack: (item: CardItem, text: string) => Promise<boolean>;
  hold: (item: CardItem, held: boolean) => Promise<unknown>;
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
 * it. `onDone` is for answering one that's no longer open, once that's sent or cancelled. `onClose` folds
 * the card back into its line. It fills its parent, which draws the box around it.
 */
export function QuestionCard({ item, actions, onDone, onClose, store = drafts }: {
  item: CardItem;
  store?: typeof drafts;
  actions: Pick<CardActions, "answer" | "askBack" | "openThread"> & Partial<Pick<CardActions, "hold">>;
  onDone?: () => void;
  onClose?: () => void;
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
  const draft = { ...saved, ...(!raw && { revision: read }), ...(onDone && { asking: false }) };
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
        return submitted.current = await (draft.asking ? actions.askBack(item, action.answer.note) : actions.answer(item, action.answer, sent?.id));
      } catch (error) {
        submitted.current = false;
        throw error;
      }
    });
    if (done) finish();
  };
  const finish = () => {
    store.set(itemDraftKey(item.id), "");
    versionsRead.delete(item.id);
    onDone?.();
  };
  const ask = (asking: boolean) => {
    change({ asking });
    field.current?.focus();
  };

  // Asking first sends no choice, so none shows as picked. Picking goes back to answering. Nor does one before
  // a new version is read, so that picking any of its choices says it was.
  const picked = draft.asking || reworded ? [] : draft.picked;
  const placeholder = draft.asking ? "What do you want to know first?" : !body.options.length ? "Your answer" : decided ? "Add a note, or say something else" : "Add a note, or answer in your own words";
  return (
    <form ref={form} aria-labelledby={`${id}-question`} className="flex min-w-0 flex-col gap-3 p-4 wrap-anywhere max-md:p-3.5" onSubmit={(e) => void submit(e)}>
      <div className="flex flex-col gap-1">
        <div className="flex min-h-6 items-center gap-2 text-xs text-muted-foreground">
          <Badge className={cn(SMALL_BADGE, decided ? TONE.info.badge : TONE.warning.badge)}>
            {earlier ? "Changing your answer" : decided ? "Decided for now" : "Waiting for you"}
          </Badge>
          <span className="flex min-w-0 gap-1"><span className="truncate">{[item.projectName, item.threadTitle].filter(Boolean).join(" · ")}</span><span className="shrink-0">· {timeAgo(item.createdAt)}</span></span>
          {!onDone && actions.hold && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-xs" className="ml-auto text-muted-foreground pointer-coarse:size-9" aria-label="More for this question">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={sending} onSelect={() => void run(() => actions.hold!(item, true))}>
                  <Pause /> Put on hold
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onClose && (
            <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground pointer-coarse:size-9" aria-label="Close this question" aria-expanded onClick={onClose}>
              <ChevronDown />
            </Button>
          )}
        </div>
        <h3 ref={heading} id={`${id}-question`} tabIndex={-1} className="text-base leading-snug font-semibold">{body.question}</h3>
        {body.context && <p className="text-sm whitespace-pre-wrap text-foreground/85">{body.context}</p>}
      </div>
      {item.outdated && <Notice icon={Clock}>May be out of date: {item.outdated}</Notice>}
      <div role="status" className={cn(!reworded && "sr-only")}>
        {reworded && (
          <div className={cn("flex flex-wrap items-center gap-2 rounded-md px-3 py-2 text-sm", TONE.info.badge)}>
            <span className="min-w-0 flex-1">The agent changed this question since you read it. This is the new version{draft.note ? ", and what you wrote is still here" : ""}.</span>
            <Button type="button" size="xs" variant="outline" className="text-foreground pointer-coarse:h-9" onClick={() => { accept(); heading.current?.focus(); }}>I’ve read it</Button>
          </div>
        )}
      </div>
      {!item.reply && body.reply && <p className="text-sm whitespace-pre-wrap">Reply from the agent: {body.reply}</p>}
      {item.reply && (
        <dl className="flex flex-col gap-0.5 rounded-md border px-3 py-2 text-[13px]">
          <dt className="text-muted-foreground">You asked: {item.reply.asked}</dt>
          <dd className="whitespace-pre-wrap">{item.reply.answer ?? "The agent stopped without answering that. You can still answer, or ask again."}</dd>
        </dl>
      )}
      {body.options.length > 0 && <Options item={item} earlier={earlier} picked={picked} questionId={`${id}-question`} disabled={sending} onPick={(labels) => accept({ picked: labels, asking: false })} />}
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
      <div className="flex flex-col gap-1.5">
        <Textarea
          ref={field}
          rows={1}
          className="min-h-9 max-h-60 resize-none bg-background"
          placeholder={placeholder}
          aria-label={placeholder}
          readOnly={sending}
          value={draft.note}
          onChange={(e) => change({ note: e.target.value })}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void submit();
          }}
        />
        {picked.length > 0 && draft.note.trim() && (
          <p className="text-xs text-muted-foreground">
            Goes with “{picked.join(", ")}”.{" "}
            <button type="button" className="rounded-sm text-foreground underline underline-offset-2 pointer-coarse:py-2" disabled={sending} onClick={() => { change({ picked: [] }); field.current?.focus(); }}>
              Send only what I wrote
            </button>
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" {...busy} disabled={!action.ready}>
          {sending && <LoaderCircle className="animate-spin" />}
          {action.label}
        </Button>
        <Button type="button" variant="outline" className={busy.className} disabled={sending} onClick={onDone ? finish : () => ask(!draft.asking)}>{onDone || draft.asking ? "Cancel" : "Ask back"}</Button>
        <OpenThread item={item} actions={actions} />
      </div>
    </form>
  );
}

/** The choices with what each means: one of them, or any where the question takes several. */
function Options({ item: { body }, earlier, picked, questionId, disabled, onPick }: {
  item: CardItem;
  earlier?: CardAnswer;
  picked: string[];
  questionId: string;
  disabled: boolean;
  onPick: (labels: string[]) => void;
}) {
  const id = useId();
  const { decided } = body;
  const before = earlier ? picksIn(body, earlier.choice) : [];
  const rows = body.options.map(({ label, consequence }, i) => {
    const on = picked.includes(label);
    const control = { "aria-labelledby": `${id}-label-${i}`, "aria-describedby": consequence ? `${id}-means-${i}` : undefined, className: "mt-0.5 border-muted-foreground/60" };
    return (
      <Label key={label} className={cn(
        "flex min-h-11 cursor-pointer items-start gap-3 px-3 py-2.5 leading-normal font-normal hover:bg-accent/50 has-focus-visible:bg-accent/50 has-disabled:cursor-default",
        on && "bg-accent hover:bg-accent has-focus-visible:bg-accent",
      )}>
        {body.multiSelect
          ? <Checkbox {...control} checked={on} disabled={disabled} onCheckedChange={(checked) => onPick(checked === true ? [...picked, label] : picked.filter((l) => l !== label))} />
          : <RadioGroupItem {...control} value={label} />}
        <span className="flex min-w-0 flex-col gap-0.5">
          <span id={`${id}-label-${i}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            {label}
            {label === body.recommended && (
              <Badge className={cn(SMALL_BADGE, decided ? TONE.info.badge : TONE.success.badge)}>{decided ? "Chosen for now" : "Recommended"}</Badge>
            )}
            {before.includes(label) && <Badge variant="outline" className={SMALL_BADGE}>Your answer</Badge>}
          </span>
          {consequence && <span id={`${id}-means-${i}`} className="text-[13px] text-muted-foreground">{consequence}</span>}
        </span>
      </Label>
    );
  });
  const box = { "aria-labelledby": questionId, className: "grid gap-0 divide-y overflow-hidden rounded-md border" };
  return body.multiSelect ? (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">Pick any</span>
      <div role="group" {...box}>{rows}</div>
    </div>
  ) : <RadioGroup {...box} disabled={disabled} value={picked[0] ?? ""} onValueChange={(label) => onPick([label])}>{rows}</RadioGroup>;
}

function OpenThread({ item, actions }: { item: CardItem; actions: Pick<CardActions, "openThread"> }) {
  const { openThread } = actions;
  if (!item.threadId || !openThread) return null;
  return <Button type="button" variant="ghost" className="ml-auto px-2 text-muted-foreground pointer-coarse:h-11 max-md:order-last max-md:ml-0" onClick={() => openThread(item.threadId!)}>Open thread</Button>;
}

function Notice({ icon: Icon, tone = "warning", children }: { icon: LucideIcon; tone?: keyof typeof TONE; children: ReactNode }) {
  return (
    <p className={cn("flex items-start gap-2 text-[13px]", TONE[tone].text)}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

function Cost({ stage, text }: { stage: CardItem["stage"]; text: string }) {
  if (stage === "soon" || stage === "hard") {
    return <Notice icon={TriangleAlert}><span className="font-semibold">{stage === "soon" ? "Changing this gets harder soon." : "Harder to change now."}</span> {text}</Notice>;
  }
  return <Notice icon={Undo2} tone="success"><span className="font-medium">Cheap to change.</span> {text}</Notice>;
}

/** When a row's Keep was last pressed. That row goes, and the next one's Keep moves under the pointer. */
let keptAt = -Infinity;

/** An item in one line, which opens its card. */
export function QuestionRow({ item, actions, onOpen }: { item: CardItem; actions: CardActions; onOpen: () => void }) {
  const row = useLeavesFocus<HTMLDivElement>(item.id);
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Its card was closed. Another row mustn't take what's meant for the card that opens.
    if (focusLeft?.itemId !== item.id) return;
    opener.current?.focus();
    focusLeft = null;
  }, []);
  const { run, busy } = useSending();
  const { body } = item;
  const { decided } = body;
  const cost = item.stage && { cheap: "cheap to change", soon: "gets harder to change soon", hard: "harder to change now" }[item.stage];
  const details = decided
    ? [item.projectName, `for now: ${body.recommended}`, cost]
    : [item.projectName, body.held && `holds ${body.held}`, timeAgo(item.createdAt)];
  const Icon = decided ? Undo2 : CircleHelp;
  // With something picked or typed, Keep would ignore it.
  const [raw] = useDraft(itemDraftKey(item.id));
  // Nor is a version the user hasn't read kept.
  const changed = changedSinceRead(item);
  const keep = () => {
    // The second press of a double click would keep one the user hasn't read.
    if (performance.now() - keptAt < 500) return;
    keptAt = performance.now();
    void run(() => actions.keep([item]));
  };
  return (
    <div ref={row} className="flex items-center gap-2 pr-3 wrap-anywhere">
      <button ref={opener} type="button" aria-expanded={false} className="flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-md py-2.5 pl-3.5 text-left -outline-offset-2 hover:bg-accent/50" onClick={onOpen}>
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium">{body.question}</span>
          <span className={cn("text-xs text-muted-foreground", item.stage === "soon" && "text-warning")}>{details.filter(Boolean).join(" · ")}</span>
          {raw && <span className="flex items-center gap-1 text-xs text-info"><PencilLine aria-hidden className="size-3" /> Not sent yet</span>}
          {changed && <span className="text-xs text-info">Changed since you read it</span>}
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </button>
      {decided && !raw && !changed && (
        <Button type="button" size="sm" variant="outline" {...busy} aria-label={`Keep: ${body.recommended}. ${body.question}`} onClick={keep}>
          Keep
        </Button>
      )}
    </div>
  );
}

type Outcome = { icon: LucideIcon; tone: string; title: string; note?: string | null; status?: string; warning?: string };

/** What an answered card says, by what became of its item. */
function outcome(state: Exclude<CardState, { is: "open" }>): Outcome {
  switch (state.is) {
    case "in-chat": return { icon: CircleCheck, tone: TONE.success.text, title: "Answered in the chat", note: state.quote && `“${state.quote}”` };
    case "held": return { icon: Pause, tone: "text-muted-foreground", title: "On hold", note: state.note };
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
      : { ...said, icon: Clock, tone: TONE.info.text, status: `Being changed${by && `, asked for${by}`}` };
    case "changed": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: "Changed" };
    case "kept": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: `Kept${by}` };
    case "put-away":
    case "answered": return { ...said, icon: CircleCheck, tone: TONE.success.text, status: by ? `Already answered${by}` : undefined };
  }
}

/** What became of an item, and what can be done about it. `onChange` opens its question again, to answer it differently. */
export function AnsweredCard({ item, actions, onChange }: { item: CardItem; actions: CardActions; onChange: () => void }) {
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
      <Icon aria-hidden className={cn("size-4.5 shrink-0", tone)} />
      <div id={id} className="flex min-w-40 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium whitespace-pre-wrap">{title}</span>
        {note && <span className="whitespace-pre-wrap text-foreground/85">{note}</span>}
        <span className="text-muted-foreground">{body.question}</span>
        {status && <span className="text-muted-foreground">{status}</span>}
        {warning && <span className="text-warning">{warning}</span>}
        {raw && <span className="text-info">What you started here {state.is === "held" ? "is kept for when it’s back" : "wasn’t sent"}{written ? `: “${written}”` : "."}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 max-md:w-full max-md:pl-7.5">
        <OpenThread item={item} actions={actions} />
        {unsent && item.threadId && button("Send", () => void run(() => actions.resend(item)).then(() => card.current?.focus()))}
        {unsent && item.projectId && button("Start a thread for this", () => void run(() => actions.start(item)))}
        {givenUp && button("Put away", () => void run(() => actions.dismiss(item)))}
        {state.is === "in-chat" && button("Undo", () => void run(() => actions.reopen(item)))}
        {state.is === "unanswered" && state.reason === "settled" && button("Bring back", () => void run(() => actions.reopen(item)))}
        {state.is === "held" && button("Bring back", () => void run(() => actions.hold(item, false)))}
        {raw && button("Discard mine", () => { drafts.set(itemDraftKey(item.id), ""); card.current?.focus(); })}
        {state.is === "unanswered" && state.reason === "unreviewed" && button("Change", onChange)}
        {"answer" in state && button(state.is === "asked-back" ? "Answer now" : "Change", onChange)}
      </div>
    </div>
  );
}

/** One item wherever it's shown: its question while it's open or being changed, else what became of it. */
export function ItemCard({ item, actions, onClose }: { item: CardItem; actions: CardActions; onClose?: () => void }) {
  const [changing, setChanging] = useDraft(item.id, beingChanged);
  const { state } = item;
  const shown = shownAnswer(state);
  // If another device replaces the answer being changed, or the agent asks again meanwhile, that shows instead.
  useLayoutEffect(() => {
    if (changing && changing !== shown) setChanging("");
  });
  if (state.is === "open") return <QuestionCard key="open" item={item} actions={actions} onClose={onClose} />;
  if (changing === shown) return <QuestionCard key="change" item={item} actions={actions} onDone={() => setChanging("")} />;
  return <AnsweredCard item={item} actions={actions} onChange={() => setChanging(shown)} />;
}

/** One of a section's items: a line until it's the open one (see useOpenCard). `onOpen("")` closes it. */
export function ListedItem({ item, actions, open, onOpen }: { item: CardItem; actions: CardActions; open: boolean; onOpen: (id: string) => void }) {
  if (item.state.is === "open" && !open) return <QuestionRow item={item} actions={actions} onOpen={() => onOpen(item.id)} />;
  return <ItemCard item={item} actions={actions} onClose={() => onOpen("")} />;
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

/** Keeps every choice among `items` that's still cheap to change. The others need their own press. */
export function KeepCheapOnes({ items, actions }: { items: readonly CardItem[]; actions: CardActions }) {
  const { run, busy } = useSending();
  // One with something typed in it isn't included.
  useDraftsOf(items.map((i) => itemDraftKey(i.id)));
  const cheap = cheapToKeep(items);
  if (cheap.length < 2) return null;
  return (
    <Button type="button" variant="ghost" size="sm" {...busy} className={cn(busy.className, "text-muted-foreground")} onClick={() => void run(() => actions.keep(cheapToKeep(items)))}>
      Keep the {cheap.length} cheap ones
    </Button>
  );
}
