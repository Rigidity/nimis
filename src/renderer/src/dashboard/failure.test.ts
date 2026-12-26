import { expect, it } from "vitest";
import { explained } from "./Failure";

it("explains the provider's errors, and leaves any other as it is", () => {
  expect([
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}', "API Error: overloaded", "API Error: 500 Internal server error",
    "exceeded retry limit, last status: 429 Too Many Requests", "unexpected status 401 Unauthorized", "API Error: Connection error.",
  ].map((error) => explained(error)?.replace("The AI provider ", ""))).toEqual([
    "was overloaded.", "was overloaded.", "had a problem.", "wasn't taking more requests for now.", "needs you to sign in again.", "couldn't be reached.",
  ]);
  for (const error of ["No worktree to run in.", "git failed: connection timed out", "Exit code 529", "API Error: 400 prompt is too long"]) expect(explained(error)).toBeNull();
});
