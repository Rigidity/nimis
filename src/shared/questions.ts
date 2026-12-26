import type { ReplyBlock } from "./types";

/** Codex also sends the questions as a plain list. Hide only that exact copy when showing cards. */
export function questionList(questions: NonNullable<Extract<ReplyBlock, { type: "text" }>["optionalQuestions"]>): string {
  return questions.map(({ title, options }) => [title, ...(options ?? []).map(label => "- " + label)].join("\n")).join("\n\n");
}

/**
 * Claude Code's AskUserQuestion tool: Claude asks the user one to four multiple-choice questions.
 * The call goes through canUseTool like any other, in every permission mode; nimis answers it by
 * allowing it with the user's answers added to its input (`answers`: question text → the chosen
 * option's label, a multi-select's labels joined with ", ", or the user's own text).
 */
export const QUESTION_TOOL = "AskUserQuestion";

export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;
  /** A short chip label ("Library", "Approach"). */
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

/** Question text → answer, as the tool's `answers` input takes it. */
export type QuestionAnswers = Record<string, string>;

/** The questions an AskUserQuestion call asks, or null if its input isn't one nimis can show. */
export function questionsOf(input: unknown): Question[] | null {
  const raw = (input as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: Question[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") return null;
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== "string" || !question.trim() || !Array.isArray(options)) return null;
    const parsed: QuestionOption[] = [];
    for (const o of options) {
      const label = (o as Record<string, unknown> | null)?.label;
      const description = (o as Record<string, unknown> | null)?.description;
      if (typeof label !== "string" || !label.trim()) return null;
      parsed.push({ label, description: typeof description === "string" ? description : "" });
    }
    // A pick is recorded by its label, so two options with the same label couldn't be told apart.
    if (new Set(parsed.map((o) => o.label)).size !== parsed.length) return null;
    questions.push({ question, header: typeof header === "string" ? header : "", options: parsed, multiSelect: multiSelect === true });
  }
  // The answers are keyed by question text, so two questions with the same text couldn't both be answered.
  if (new Set(questions.map((q) => q.question)).size !== questions.length) return null;
  return questions;
}

/** The questions a tool call asks, if it's an AskUserQuestion call nimis can show as one; otherwise null. */
export function questionsIn(toolName: string, input: unknown): Question[] | null {
  return toolName === QUESTION_TOOL ? questionsOf(input) : null;
}

/** One question's answer as the user gave it: the options picked, and their own text ("Other"). */
export interface QuestionChoice {
  picked: string[];
  other: string;
}

/** The answer text for one question, or "" when the user hasn't answered it yet. */
export function answerText(question: Question, choice: QuestionChoice | undefined): string {
  if (!choice) return "";
  const other = choice.other.trim();
  // Labels in the order Claude listed them, whatever order they were clicked in.
  const picked = question.options.map((o) => o.label).filter((label) => choice.picked.includes(label));
  const parts = question.multiSelect ? [...picked, ...(other ? [other] : [])] : other ? [other] : picked.slice(0, 1);
  return parts.join(", ");
}

/**
 * Checks answers sent for a question's call: every question answered with some text, and nothing
 * else. Returns the answers to give Claude Code, or throws saying what's wrong.
 */
export function checkAnswers(input: unknown, answers: unknown): QuestionAnswers {
  const questions = questionsOf(input);
  if (!questions) throw new Error("This tool call isn't a question.");
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new Error("Answers must be an object.");
  const given = answers as Record<string, unknown>;
  const known = new Set(questions.map((q) => q.question));
  for (const key of Object.keys(given)) if (!known.has(key)) throw new Error(`There's no question "${key}".`);
  const checked: QuestionAnswers = Object.create(null);
  for (const { question } of questions) {
    const answer = Object.hasOwn(given, question) ? given[question] : undefined;
    if (typeof answer !== "string" || !answer.trim()) throw new Error(`Answer "${question}" first.`);
    checked[question] = answer.trim();
  }
  return checked;
}

/** The message Claude gets when a thread watching its thread dismisses its questions (see Approvals.answerForThread). */
export const DISMISSED_BY_THREAD = "The thread watching yours dismissed your questions without answering them. Carry on as best you can, or ask the user in your reply.";

/** How answeredLater starts, which an agent gets when the user puts its questions off. */
export const PUT_OFF = "The user will answer this later, from the dashboard.";
/** What a sub-agent's question got in the sleep mode older versions had. */
const USER_AWAY = "The user is away and can't answer.";
export const isPutOff = (result: string): boolean => result.startsWith(PUT_OFF) || result.startsWith(USER_AWAY);

/** The message Claude gets when the user dismisses its questions without answering them. */
export const DISMISSED_MESSAGE = "The user dismissed your questions without answering them. Don't ask them again unless they want you to; carry on, or ask them in your reply.";
