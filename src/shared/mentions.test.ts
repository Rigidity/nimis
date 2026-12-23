import { expect, it } from "vitest";
import { withoutMentions } from "./mentions";

it("puts a space after an @ that starts a word", () => {
  expect(withoutMentions("@docs/a @~/b\n@\"c d\" 。@e @@f\t@@@g")).toBe("@ docs/a @ ~/b\n@ \"c d\" 。@ e @@ f\t@@@ g");
  expect(withoutMentions("\u00a0@a \u200b@b")).toBe("\u00a0@ a \u200b@ b");
});

it("leaves other text alone, including its own output", () => {
  for (const text of ['a@b.test import "@types/node" (@me) x@@y', "@@ -1 +1 @@", "at @ noon", "@"]) expect(withoutMentions(text)).toBe(text);
  const once = withoutMentions("@a @@b");
  expect(withoutMentions(once)).toBe(once);
});
