import { Check, MessageCircleQuestion } from "lucide-react";
import { useState } from "react";
import type { ApprovalRequest } from "@shared/types";
import { answerText, DISMISSED_MESSAGE, type Question, type QuestionChoice, questionsOf } from "@shared/questions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { showError } from "./errors";

/** Claude's questions as a form: an option (or several) or the user's own text for each, then Submit or Dismiss. */
export function QuestionForm({ request, who = "Claude" }: { request: ApprovalRequest; who?: string }) {
  const questions = questionsOf(request.input) ?? [];
  const [choices, setChoices] = useState<Record<string, QuestionChoice>>({});
  const [sending, setSending] = useState(false);
  const answers = Object.fromEntries(questions.map((q) => [q.question, answerText(q, choices[q.question])]));
  const unanswered = questions.filter((q) => !answers[q.question]).length;

  const change = (question: Question, next: (c: QuestionChoice) => QuestionChoice) =>
    setChoices((all) => ({ ...all, [question.question]: next(all[question.question] ?? { picked: [], other: "" }) }));

  const send = async (run: () => Promise<void>) => {
    setSending(true);
    try {
      await run();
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
        if (!unanswered) void send(() => window.nimis.answerQuestion(request.id, answers));
      }}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <MessageCircleQuestion className="size-4 text-warning" />
        {who} {questions.length > 1 ? "has some questions" : "has a question"}
      </div>
      {questions.map((q) => {
        const choice = choices[q.question];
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
            <div role={q.multiSelect ? "group" : "radiogroup"} aria-label={q.question} className="grid gap-1.5 sm:grid-cols-2">
              {q.options.map((o) => {
                const on = !!choice?.picked.includes(o.label) && (q.multiSelect || !choice.other.trim());
                return (
                  <button
                    key={o.label}
                    type="button"
                    role={q.multiSelect ? "checkbox" : "radio"}
                    aria-checked={on}
                    disabled={sending}
                    onClick={() =>
                      change(q, (c) =>
                        q.multiSelect
                          ? { ...c, picked: on ? c.picked.filter((l) => l !== o.label) : [...c.picked, o.label] }
                          : // One answer: picking an option replaces the user's own text.
                            { picked: [o.label], other: "" },
                      )
                    }
                    className={cn(
                      "flex min-w-0 items-start gap-2 rounded-md border bg-background px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent/60 disabled:opacity-60",
                      on && "border-primary ring-1 ring-primary",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center border border-muted-foreground/50",
                        q.multiSelect ? "rounded-sm" : "rounded-full",
                        on && "border-primary bg-primary text-primary-foreground",
                      )}
                    >
                      {on && <Check className="size-3" strokeWidth={3} />}
                    </span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-medium">{o.label}</span>
                      {o.description && <span className="text-xs text-muted-foreground">{o.description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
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
          </fieldset>
        );
      })}
      <div className="flex items-center justify-end gap-2">
        {unanswered > 0 && questions.length > 1 && <span className="mr-auto text-xs text-muted-foreground">{unanswered} left to answer</span>}
        <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => void send(() => window.nimis.resolveApproval(request.id, false, DISMISSED_MESSAGE))}>
          Dismiss
        </Button>
        <Button type="submit" size="sm" disabled={sending || unanswered > 0}>
          Submit
        </Button>
      </div>
    </form>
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
