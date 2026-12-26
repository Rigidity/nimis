import { describe, expect, it } from "vitest";
import { answersWith, answerText, checkAnswers, type Question, questionsIn, questionsOf, questionsTitle } from "./questions";

const options = [
  { label: "A", description: "First" },
  { label: "B", description: "Second" },
  { label: "C", description: "Third" },
];
const single: Question = { question: "Which one?", header: "Pick", options, multiSelect: false };
const multi: Question = { question: "Which ones?", header: "Many", options, multiSelect: true };

it("titles several questions by the agent's labels for them, if each has one", () => {
  expect(questionsTitle([single])).toBe("Which one?");
  expect(questionsTitle([single, multi])).toBe("Pick and Many");
  expect(questionsTitle([single, multi, { ...single, question: "How?", header: "Way" }])).toBe("Pick, Many and Way");
  expect(questionsTitle([single, { ...multi, header: "Pick" }])).toBe("Pick");
  expect(questionsTitle([single, { ...multi, header: " " }])).toBe("Which one? and 1 more");
});

describe("questionsOf", () => {
  it("reads an AskUserQuestion call's questions", () => {
    expect(questionsOf({ questions: [single, { ...multi, options: [{ label: "A", description: "First", preview: "x" }, { label: "B" }] }] })).toEqual([
      single,
      { ...multi, options: [{ label: "A", description: "First" }, { label: "B", description: "" }] },
    ]);
  });

  it("is null for input it can't show", () => {
    expect(questionsOf(undefined)).toBeNull();
    expect(questionsOf({ questions: [] })).toBeNull();
    expect(questionsOf({ questions: [{ ...single, question: "" }] })).toBeNull();
    expect(questionsOf({ questions: [{ ...single, options: [{ description: "no label" }] }] })).toBeNull();
    // Answers are keyed by question text.
    expect(questionsOf({ questions: [single, single] })).toBeNull();
    // Picks are keyed by label.
    expect(questionsOf({ questions: [{ ...single, options: [options[0], options[0]] }] })).toBeNull();
    expect(questionsIn("AskUserQuestion", { questions: [single] })).toEqual([single]);
    expect(questionsIn("Bash", { questions: [single] })).toBeNull();
  });
});

describe("answerText", () => {
  it("is the picked option, or the user's own text instead", () => {
    expect(answerText(single, undefined)).toBe("");
    expect(answerText(single, { picked: ["B"], other: "" })).toBe("B");
    expect(answerText(single, { picked: ["B"], other: "  my own  " })).toBe("my own");
  });

  it("joins a multi-select's picks in the options' order, then the user's own text", () => {
    expect(answerText(multi, { picked: ["C", "A"], other: "" })).toBe("A, C");
    expect(answerText(multi, { picked: ["B"], other: "D" })).toBe("B, D");
    expect(answerText(multi, { picked: [], other: " " })).toBe("");
  });
});

describe("checkAnswers", () => {
  it("requires and preserves answers even for names inherited by plain objects", () => {
    const input = { questions: ["constructor", "__proto__"].map(question => ({ ...single, question })) };
    const answers = { constructor: "one", ["__proto__"]: "two" };
    expect(() => checkAnswers(input, Object.create(answers))).toThrow();
    expect(Object.entries(checkAnswers(input, answers))).toEqual(Object.entries(answers));
  });
  const input = { questions: [single, multi] };

  it("takes an answer for every question", () => {
    expect(checkAnswers(input, { "Which one?": " A ", "Which ones?": "A, B" })).toEqual({ "Which one?": "A", "Which ones?": "A, B" });
  });

  it("refuses missing, blank or unknown answers", () => {
    expect(() => checkAnswers(input, { "Which one?": "A" })).toThrow(/Answer "Which ones\?"/);
    expect(() => checkAnswers(input, { "Which one?": "A", "Which ones?": "  " })).toThrow(/Answer/);
    expect(() => checkAnswers(input, { "Which one?": "A", "Which ones?": "B", "Other?": "C" })).toThrow(/no question "Other\?"/);
    expect(() => checkAnswers(input, ["A", "B"])).toThrow(/object/);
    expect(() => checkAnswers({ command: "ls" }, {})).toThrow(/isn't a question/);
  });
});

it("puts what was said about a whole call with the questions left, else with the last answer", () => {
  const ask = (question: string): Question => ({ question, header: "", multiSelect: false, options: [{ label: "A", description: "" }] });
  const questions = [ask("one"), ask("two")];
  const a = { picked: ["A"], other: "" };
  expect(answersWith(questions, new Map([["one", a]]), "")).toEqual({ one: "A", two: "" });
  expect(answersWith(questions, new Map([["one", a]]), " later ")).toEqual({ one: "A", two: "later" });
  expect(answersWith(questions, new Map([["one", a], ["two", a]]), "soon")).toEqual({ one: "A", two: "A — soon" });
});
