import {Owner, useDecisionOwner} from "./decisionOwner";
import { MessageCircleQuestion } from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";
import type { ApprovalRequest } from "@shared/types";
import { answerText, DISMISSED_MESSAGE, type Question, type QuestionChoice, type QuestionOption } from "@shared/questions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { type DashboardItem, isQuestion } from "@shared/dashboard";
import { saveCardDraft } from "./cardAnswer";
import type { DraftStore } from "./drafts";
import { showError } from "./errors";

/**
 * Half-given answers by approval id, so switching threads (or the card moving into its tool call once
 * that arrives) doesn't lose them. An entry goes once its answers are sent; one for a question answered
 * elsewhere or cancelled stays until the window reloads, which costs a few strings.
 */
export const QuestionDrafts = createContext(new Map<string, Map<string, QuestionChoice>>());

/** Claude's questions as a form: an option (or several) or the user's own text for each, then Submit or Dismiss. */
export function QuestionForm({ request, questions, who = "Claude" }: { request: ApprovalRequest; questions: Question[]; who?: string }) {
  const api=useDecisionOwner();
  const drafts = useContext(QuestionDrafts);
  const owner = useContext(Owner);
  const key = owner ? owner.trustId + "/" + request.id : request.id;
  const [choices, setChoices] = useState(() => drafts.get(key) ?? new Map<string, QuestionChoice>());
  const [sending, setSending] = useState(false);
  const answers = Object.fromEntries(questions.map((q) => [q.question, answerText(q, choices.get(q.question))]));
  const unanswered = questions.filter((q) => !answers[q.question]).length;

  const change = (question: Question, next: (c: QuestionChoice) => QuestionChoice) =>
    setChoices((all) => {
      const updated = new Map(all).set(question.question, next(all.get(question.question) ?? { picked: [], other: "" }));
      drafts.set(key, updated);
      return updated;
    });

  const send = async (run: () => Promise<void>) => {
    setSending(true);
    try {
      await run();
      drafts.delete(key);
    } catch (err) {
      showError(err);
      setSending(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-3 border-t border-warning/30 bg-warning/10 px-3 py-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!unanswered) void send(() => api.answerQuestion(request.id, answers));
      }}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <MessageCircleQuestion className="size-4 text-warning" />
        {who} {questions.length > 1 ? "has some questions" : "has a question"}
      </div>
      {questions.map((q) => {
        const choice = choices.get(q.question);
        return (
          <fieldset key={q.question} className="flex min-w-0 flex-col gap-1.5">
            <legend className="mb-1.5 flex items-start gap-2 text-sm">
              {q.header && (
                <Badge variant="outline" className="mt-px bg-background">
                  {q.header}
                </Badge>
              )}
              <span className="min-w-0">
                {q.question}
                {q.multiSelect && <span className="text-muted-foreground"> (pick any)</span>}
              </span>
            </legend>
            {q.options.length === 0 ? null : q.multiSelect ? (
              <div role="group" aria-label={q.question} className="grid gap-1.5 sm:grid-cols-2">
                {q.options.map((o) => {
                  const on = !!choice?.picked.includes(o.label);
                  return (
                    <OptionCard key={o.label} option={o} on={on}>
                      <Checkbox
                        className="mt-0.5 bg-background"
                        checked={on}
                        disabled={sending}
                        onCheckedChange={(checked) =>
                          change(q, (c) => ({ ...c, picked: checked === true ? [...c.picked, o.label] : c.picked.filter((l) => l !== o.label) }))
                        }
                      />
                    </OptionCard>
                  );
                })}
              </div>
            ) : (
              <RadioGroup
                aria-label={q.question}
                className="grid gap-1.5 sm:grid-cols-2"
                disabled={sending}
                // The user's own text is the answer while there is any, so no option shows as picked.
                value={choice && !choice.other.trim() ? (choice.picked[0] ?? "") : ""}
                // Picking an option replaces the user's own text.
                onValueChange={(label) => change(q, () => ({ picked: [label], other: "" }))}
              >
                {q.options.map((o) => {
                  const on = !!choice && !choice.other.trim() && choice.picked[0] === o.label;
                  return (
                    <OptionCard key={o.label} option={o} on={on}>
                      <RadioGroupItem value={o.label} className="mt-0.5 bg-background" />
                    </OptionCard>
                  );
                })}
              </RadioGroup>
            )}
            {!q.options.length ? (
              <Textarea
                className="bg-background"
                placeholder="Your answer"
                aria-label={q.question}
                disabled={sending}
                value={choice?.other ?? ""}
                onChange={(e) => {
                  const other = e.target.value;
                  change(q, () => ({ picked: [], other }));
                }}
              />
            ) : (
              <Input
                className="h-8 bg-background"
                placeholder={q.multiSelect ? "Other (added to what you pick)" : "Other: your own answer"}
                aria-label={`Other answer to: ${q.question}`}
                disabled={sending}
                value={choice?.other ?? ""}
                onChange={(e) => {
                  const other = e.target.value;
                  change(q, (c) => ({ ...c, other }));
                }}
              />
            )}
          </fieldset>
        );
      })}
      <div className="flex items-center justify-end gap-2">
        {unanswered > 0 && questions.length > 1 && <span className="mr-auto text-xs text-muted-foreground">{unanswered} left to answer</span>}
        <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => void send(() => api.resolveApproval(request.id, false, DISMISSED_MESSAGE))}>
          Dismiss
        </Button>
        {!owner && !request.agentId && (
          <Button type="button" size="sm" variant="outline" disabled={sending} title="Keeps this question in the chat and lets the agent carry on" onClick={() => void send(async () => keepForLater(await window.nimis.answerQuestionLater(request.id), questions, choices))}>
            Answer later
          </Button>
        )}
        <Button type="submit" size="sm" disabled={sending || unanswered > 0}>
          Submit
        </Button>
      </div>
    </form>
  );
}

/** Carries what was picked and written in a form over to the cards its questions became, one for each in order. */
export function keepForLater(items: DashboardItem[], questions: Question[], choices: ReadonlyMap<string, QuestionChoice>, store?: DraftStore): void {
  questions.forEach((question, i) => {
    const item = items[i];
    const given = choices.get(question.question);
    if (!given || !item || !isQuestion(item)) return;
    const note = given.other.trim();
    // As in the form: with one pick, the user's own text replaces it.
    const picked = question.multiSelect || !note ? given.picked : [];
    saveCardDraft(item, { revision: item.revision, picked, note, asking: false }, undefined, store);
  });
}

/** One option as a card: its control (a radio button or a checkbox), label and description, all clickable. */
function OptionCard({ option, on, children }: { option: QuestionOption; on: boolean; children: ReactNode }) {
  return (
    <Label
      className={cn(
        "flex min-w-0 cursor-pointer items-start gap-2 rounded-md border bg-background px-2.5 py-2 text-sm font-normal transition-colors hover:bg-accent/60 has-disabled:cursor-default has-disabled:opacity-60",
        on && "border-primary ring-1 ring-primary",
      )}
    >
      {children}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{option.label}</span>
        {option.description && <span className="text-xs text-muted-foreground">{option.description}</span>}
      </span>
    </Label>
  );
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
