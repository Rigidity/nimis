import { expect, it } from "vitest";
import { asPlainText, withoutMentions } from "./mentions";

it("puts a space after an @ that starts a word", () => {
  expect(withoutMentions("@docs/a @~/b\n@\"c d\" 。@e @@f\t@@@g")).toBe("@ docs/a @ ~/b\n@ \"c d\" 。@ e @@ f\t@@@ g");
  expect(withoutMentions("\u00a0@a \u200b@b")).toBe("\u00a0@ a \u200b@ b");
});

it("leaves other text alone, including its own output", () => {
  for (const text of ['a@b.test import "@types/node" (@me) x@@y', "@@ -1 +1 @@", "at @ noon", "@"]) expect(withoutMentions(text)).toBe(text);
  const once = withoutMentions("@a @@b");
  expect(withoutMentions(once)).toBe(once);
});

it("puts a space before a / that starts a message", () => {
  expect(asPlainText("/review @src/a.ts\n/compact")).toBe(" /review @ src/a.ts\n/compact");
  for (const text of ["See /review", " /review", "a/b", ""]) expect(asPlainText(text)).toBe(text);
  expect(asPlainText(asPlainText("/review"))).toBe(" /review");
});
