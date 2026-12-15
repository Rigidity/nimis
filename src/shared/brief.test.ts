import { expect, it } from "vitest";
import {replyBrief} from "./brief";

const detail = "The tests are running. ".repeat(10);
it("uses a supplied headline or the local rule without repeating the lead",()=>{
  expect(replyBrief(detail,"Checking the build").brief).toBe("Checking the build");
  expect(replyBrief("Done. Build passed. "+detail)).toMatchObject({brief:"Build passed.",rest:expect.stringContaining("Done.")});
  expect(replyBrief("Build passed. "+detail).rest).not.toContain("Build passed");
  expect(replyBrief("Done. All green.").brief).toBeNull();
});
it("puts blockers and complete questions first",()=>{
  const question="Should I "+ "wait for the checks and ".repeat(10)+"merge?";
  expect(replyBrief(detail+question+" Blocked by CI. Continue?", "Tests").brief).toBe("Blocked by CI.\n"+question+"\nContinue?");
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
