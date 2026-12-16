import { z } from "zod";
import { questionsOf } from "@shared/questions";

// Some Codex models only offer request_user_input_async. A dynamic call has
// a response channel even on those models. It grants no access to MCP tools.
// @prompt Codex blocking and optional questions
export const inputInstructions = "For required input call nimis_input.ask and wait for answers. If unavailable, use blocking request_user_input. Async questions are optional only. Acceptance, dismissal and silence are not answers. If neither blocking tool works, ask in your final reply and stop dependent work until the user answers.";
// @endprompt

const schema = z.object({
  questions: z.array(z.object({
    question: z.string(),
    options: z.array(z.string()).describe("Distinct choices, or an empty array for free text."),
  })).min(1).max(4),
});

export const inputTool = {
  type: "namespace", name: "nimis_input", description: inputInstructions,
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
  return codexQuestions({ questions: parsed.data.questions.map(({ question, options }) => ({
    question, options: options.map(label => ({ label })),
  })) });
}

export const optionalQuestions = z.array(z.object({
  title: z.string().trim().min(1),
  options: z.array(z.string().trim()).transform(labels => labels.filter(Boolean)).nullish(),
})).min(1);
