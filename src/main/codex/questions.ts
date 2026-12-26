import { z } from "zod";
import type { QuestionMode } from "@shared/dashboard";
import { questionsOf } from "@shared/questions";

// Some Codex models only offer request_user_input_async. A dynamic call has
// a response channel even on those models. It grants no access to MCP tools.
// @prompt Codex blocking and optional questions
const NATIVE = "Acceptance, dismissal and silence are not answers. If neither blocking tool works, ask in your final reply and stop dependent work until the user answers.";
const STOP = `For required input call nimis_input.ask and wait for answers. If unavailable, use blocking request_user_input. Async questions are optional only. ${NATIVE}`;
/** Without this, Codex takes any required input to the native tool, whatever it was told about the dashboard. */
const DASHBOARD = `nimis_input.ask is the native question. Call it only in Plan mode or when ask_user tells you to, and wait for answers. If unavailable, use blocking request_user_input. ${NATIVE} Outside those cases use ask_user for every question, including optional ones. Never use request_user_input_async outside Plan mode.`;
const TOOL = "Native questions, which stop the thread until the user answers. Your instructions say when to use them.";
// @endprompt

/** How Codex asks natively, by the thread's step of the question setting. */
export const inputInstructions = (step: QuestionMode = "ask"): string => (step === "ask" ? STOP : DASHBOARD);

const schema = z.object({
  questions: z.array(z.object({
    question: z.string(),
    header: z.string().optional().describe('What it asks about, in a word or two, like "Format". With several questions, these are the title the user sees.'),
    options: z.array(z.string()).describe("Distinct choices, or an empty array for free text."),
  })).min(1).max(4),
});

/** The same for every step: a session whose tools changed has to start over. */
export const inputTool = {
  type: "namespace", name: "nimis_input", description: TOOL,
  tools: [{ type: "function", name: "ask", description: "Wait for the user to answer all questions. Never assume a default.", inputSchema: z.toJSONSchema(schema) }],
};

// The backend trims submitted answers. Reject choices that would become indistinguishable.
export function codexQuestions(input: unknown) {
  const questions = questionsOf(input);
  if (questions?.some(({ options }) => new Set(options.map(o => o.label.trim())).size !== options.length)) return null;
  return questions;
}

export function blockingQuestions(args: unknown) {
  const parsed = schema.safeParse(args);
  if (!parsed.success) return null;
  return codexQuestions({ questions: parsed.data.questions.map(({ question, header, options }) => ({
    question, header, options: options.map(label => ({ label })),
  })) });
}

export const optionalQuestions = z.array(z.object({
  title: z.string().trim().min(1),
  options: z.array(z.string().trim()).transform(labels => labels.filter(Boolean)).nullish(),
})).min(1);
