import {Owner, useDecisionOwner} from "./decisionOwner";
import { MessageCircleQuestion } from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";
import type { ApprovalRequest } from "@shared/types";
import { answersWith, answerText, type Question, type QuestionChoice, type QuestionOption } from "@shared/questions";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { showError } from "./errors";
import { ReplyField } from "./ReplyField";

/**
 * Half-given answers by approval id, so switching threads (or the card moving into its tool call once
 * that arrives) doesn't lose them. An entry goes once its answers are sent; one for a question answered
 * elsewhere or cancelled stays until the window reloads, which costs a few strings.
 */
export const QuestionDrafts = createContext(new Map<string, Map<string, QuestionChoice>>());

/** The box a question is answered in. */
export const QUESTION_BOX = "flex flex-col gap-3 border-t border-warning/30 bg-warning/10 px-3 py-2.5";
/** Its choices, side by side where they fit. */
export const QUESTION_CHOICES = "grid gap-1.5 sm:grid-cols-2";

export function QuestionHeading({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-sm font-medium">
      <MessageCircleQuestion className="size-4 shrink-0 text-warning" />
      {children}
    </div>
  );
}

/** Where the user's own words are kept, beside each question's choice. No question is blank. */
const SAID = "";

/** Claude's questions as a form: an option (or several) for each, and one field for the user's own words, which answers those without one. `listed` is as in PendingApproval: a single question is its row's title too. */
export function QuestionForm({ request, questions, who = "Claude", listed }: { request: ApprovalRequest; questions: Question[]; who?: string; listed?: boolean }) {
  const api=useDecisionOwner();
  const drafts = useContext(QuestionDrafts);
  const owner = useContext(Owner);
  const key = owner ? owner.trustId + "/" + request.id : request.id;
  const [choices, setChoices] = useState(() => drafts.get(key) ?? new Map<string, QuestionChoice>());
  const [sending, setSending] = useState(false);
  const said = choices.get(SAID)?.other ?? "";
  const answers = answersWith(questions, choices, said);
  const unanswered = Object.values(answers).filter((a) => !a).length;
  const titled = listed && questions.length === 1;
  const picked = questions.some((q) => answerText(q, choices.get(q.question)));

  const change = (question: string, next: (c: QuestionChoice) => QuestionChoice) =>
    setChoices((all) => {
      const updated = new Map(all).set(question, next(all.get(question) ?? { picked: [], other: "" }));
      drafts.set(key, updated);
      return updated;
    });

  const send = async () => {
    if (sending || unanswered || owner?.held) return;
    setSending(true);
    try {
      await api.answerQuestion(request.id, answers);
      drafts.delete(key);
    } catch (err) {
      showError(err);
      setSending(false);
    }
  };

  return (
    <form
      className={cn(QUESTION_BOX, listed && "border-t-0")}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {(!listed || request.agentId) && <QuestionHeading>{who} {questions.length > 1 ? "has some questions" : "has a question"}</QuestionHeading>}
      {questions.map((q) => {
        const choice = choices.get(q.question);
        return (
          <fieldset key={q.question} aria-label={titled ? q.question : undefined} className="flex min-w-0 flex-col gap-1.5">
            {titled ? q.multiSelect && <span className="text-xs text-muted-foreground">Pick any</span> : <legend className="mb-1.5 flex items-start gap-2 text-sm">
              {q.header && (
                <Badge variant="outline" className="mt-px bg-background">
                  {q.header}
                </Badge>
              )}
              <span className="min-w-0">
                {q.question}
                {q.multiSelect && <span className="text-muted-foreground"> (pick any)</span>}
              </span>
            </legend>}
            {q.options.length === 0 ? null : q.multiSelect ? (
              <div role="group" aria-label={q.question} className={QUESTION_CHOICES}>
                {q.options.map((o) => {
                  const on = !!choice?.picked.includes(o.label);
                  return (
                    <OptionCard key={o.label} option={o} on={on}>
                      <Checkbox
                        className="mt-0.5 bg-background"
                        checked={on}
                        disabled={sending}
                        onCheckedChange={(checked) =>
                          change(q.question, (c) => ({ ...c, picked: checked === true ? [...c.picked, o.label] : c.picked.filter((l) => l !== o.label) }))
                        }
                      />
                    </OptionCard>
                  );
                })}
              </div>
            ) : (
              <RadioGroup
                aria-label={q.question}
                className={QUESTION_CHOICES}
                disabled={sending}
                value={choice?.picked[0] ?? ""}
                onValueChange={(label) => change(q.question, () => ({ picked: [label], other: "" }))}
              >
                {q.options.map((o) => {
                  const on = choice?.picked[0] === o.label;
                  return (
                    <OptionCard key={o.label} option={o} on={on}>
                      <RadioGroupItem value={o.label} className="mt-0.5 bg-background" {...unpicks(on, () => change(q.question, () => ({ picked: [], other: "" })))} />
                    </OptionCard>
                  );
                })}
              </RadioGroup>
            )}
            {!q.options.length && questions.length > 1 && (
              <Textarea
                className="bg-background"
                placeholder="Your answer"
                aria-label={q.question}
                disabled={sending}
                value={choice?.other ?? ""}
                onChange={(e) => {
                  const other = e.target.value;
                  change(q.question, () => ({ picked: [], other }));
                }}
              />
            )}
          </fieldset>
        );
      })}
      <ReplyField
        label={questions.length > 1 ? "Reply to these questions" : `Reply to: ${questions[0].question}`}
        placeholder={replyHint(questions.some((q) => q.options.length), picked && !unanswered)}
        className="bg-background"
        value={said}
        onChange={(other) => change(SAID, () => ({ picked: [], other }))}
        onSend={() => void send()}
        ready={!unanswered && !owner?.held}
        busy={sending}
      />
      {unanswered > 0 && picked && <span className="text-xs text-muted-foreground">{unanswered} left to answer</span>}
    </form>
  );
}

/** For the radio button of the choice that's picked: pressing it again clears it, which radio buttons don't do by themselves. */
export const unpicks = (on: boolean, clear: () => void) => ({ onClick: on ? clear : undefined });

/** What a question's field says: its words can go with a choice, or be all of the answer. */
export const replyHint = (choices: boolean, picked: boolean) => picked ? "Add a note, or just send…" : choices ? "Pick an answer, or say anything…" : "Your answer…";

/** One option as a card: its control (a radio button or a checkbox), label, `badges` and description, all clickable. The label's `id` is for naming the control. */
export function OptionCard({ option, on, id, badges, preview, children }: { option: QuestionOption; on: boolean; id?: string; badges?: ReactNode; preview?: ReactNode; children: ReactNode }) {
  const frame = cn(
    "flex min-w-0 items-start gap-2 rounded-md border bg-background text-sm transition-colors hover:bg-accent/60 has-disabled:opacity-60",
    on && "border-primary ring-1 ring-primary",
  );
  const label = (
    <Label className={cn(preview ? "min-w-0 flex-1 items-start self-stretch" : frame, "cursor-pointer px-2.5 py-2 font-normal has-disabled:cursor-default")}>
      {children}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span id={id} className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">{option.label}{badges}</span>
        {option.description && <span id={id && `${id}-means`} className="text-xs text-muted-foreground">{option.description}</span>}
      </span>
    </Label>
  );
  // Keep the zoom button outside the label so inspecting an option never selects it.
  return preview ? <div className={cn(frame, "max-sm:flex-col max-sm:gap-0")}>{label}{preview}</div> : label;
}

/** What a question call asked, readably, in place of its raw input. */
export function QuestionList({ questions }: { questions: Question[] }) {
  return (
    <div className="flex flex-col gap-3 px-3 pt-3">
      {questions.map((q) => (
        <div key={q.question} className="flex flex-col gap-1 text-sm">
          <div className="flex items-start gap-2">
            {q.header && <Badge variant="outline">{q.header}</Badge>}
            <span className="min-w-0 font-medium">{q.question}</span>
          </div>
          <ul className="ml-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
            {q.options.map((o) => (
              <li key={o.label}>
                <span className="text-foreground">{o.label}</span>
                {o.description && ` · ${o.description}`}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
