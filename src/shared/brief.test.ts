import { expect, it } from "vitest";
import { readSpokenBrief, replyBrief } from "./brief";

const detail = "The tests are running. ".repeat(10);
it("uses a supplied headline or the local rule without repeating the lead", () => {
  expect(replyBrief(detail, "Checking the build").brief).toBe("Checking the build");
  expect(replyBrief("Done. Build passed. " + detail)).toMatchObject({ brief: "Build passed.", rest: expect.stringContaining("Done.") });
  expect(replyBrief("Build passed. " + detail).rest).not.toContain("Build passed");
  expect(replyBrief("Done. All green.").brief).toBeNull();
});
it("puts blockers and complete questions first", () => {
  const question = "Should I " + "wait for the checks and ".repeat(10) + "merge?";
  expect(replyBrief(detail + question + " Blocked by CI. Continue?", "Tests").brief).toBe("Blocked by CI.\n" + question + "\nContinue?");
});
it("keeps a question across abbreviations", () => {
  const q = "Should I compare main vs. staging before merging?";
  expect(replyBrief(detail + q).brief).toBe(q);
});
it("resumes after a spoken PR headline", () => {
  const result = replyBrief("PR #42 merged. " + detail);
  expect(result.brief).toMatch(/pull request 42 merged/i);
  expect(result.rest).not.toContain("42");
});
it("clips after pronouncing a long PR opener", () => {
  const tail = "with all the changes ".repeat(12).trim() + ".";
  const { brief, rest } = replyBrief("PR #42 merged " + tail);
  expect(brief?.replace(/…$/, "") + " " + rest).toBe("pull request 42 merged " + tail);
});
it("skips empty blocker labels and negatives before a decision", () => {
  expect(replyBrief("## Blockers\nNo blockers. Please choose a deployment region. " + detail).brief).toBe("Please choose a deployment region.");
});

it("reads the action under a priority heading and resumes after a linked PR", () => {
  expect(replyBrief("## Action required\nPlease choose a region. " + detail).brief).toBe("Please choose a region.");
  expect(replyBrief("[#42](https://github.com/org/repo/pull/42) merged. " + detail).rest).not.toContain("42");
});

it("allows natural wording but requires decisions and complete questions", () => {
  const decision = "Please choose a region.";
  const question = "Should I use London or Sydney?";
  const { required } = replyBrief(detail + decision + " " + question);
  expect(required).toEqual([decision, question]);
  expect(readSpokenBrief(question, required)).toBeNull();
  expect(readSpokenBrief(decision + " " + question, required)).toBe(decision + " " + question);
  expect(readSpokenBrief("One. Two. Three.", [])).toBeNull();
  expect(readSpokenBrief("Everything is ready. " + question, [question])).toBe("Everything is ready. " + question);
});

it("keeps the options following a decision in both the fallback and model guard", () => {
  const { brief, required } = replyBrief(detail + "\n\nPlease choose a deployment target:\n\n- London\n- Sydney");
  expect(brief).toContain("London");
  expect(brief).toContain("Sydney");
  expect(readSpokenBrief("Please choose a deployment target:", required)).toBeNull();
});

it.each(["~~Build failed.~~ Build passed.", "**The build passed.**", "## Build passed", "1. Build passed", "Build passed.\n- Logs attached."])(
  "rejects Markdown in %s",
  (answer) => {
    expect(readSpokenBrief(answer, [])).toBeNull();
  },
);

it("keeps decision headings with the choices underneath", () => {
  const { required } = replyBrief(detail + "\n\n## Decision needed\n\n- London\n- Sydney");
  expect(required).toEqual(["Decision needed.", "London.", "Sydney."]);
});

it("keeps repeated prompts and option text in order even when an option sounds like an instruction", () => {
  const { required } = replyBrief(detail + "\n\nWhich target?\n- Deploy to London\n- Choose Sydney for lower cost\n\nWhich target?\n- Oslo\n- Paris");
  expect(required).toEqual(["Which target?", "Deploy to London.", "Choose Sydney for lower cost.", "Which target?", "Oslo.", "Paris."]);
});

it("preserves a decision paragraph and a question with a separate options label", () => {
  expect(replyBrief(detail + "\n\n## Decision needed\nPick London or Sydney before I proceed.").required).toContain("Pick London or Sydney before I proceed.");
  expect(replyBrief(detail + "\n\nWhich region?\n\nOptions:\n- London\n- Sydney").required).toEqual(["Which region?", "Options:", "London.", "Sydney."]);
});
