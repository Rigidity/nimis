import { describe, expect, it } from "vitest";
import { commandChoices, commandToken } from "./slashCommands";

const provider = [
  { name: "review:pr", description: "Inspect changes", argumentHint: "<number>" },
  { name: "goal", description: "reserved" },
  { name: "model", description: "collision" },
  { name: "docs", description: "Find documentation", skill: true },
];
const options = { compact: true, clear: true, standalone: true, codex: false };
function labels(text: string, overrides = {}) {
  return commandChoices(commandToken(text, text.length)!, provider, { ...options, ...overrides }).map(row => row.label);
}
describe("composer command choices", () => {
  it("keeps paths, escaped slashes, arguments and text after the caret literal", () => {
    for (const s of ["https://", "./", "/tmp/", "src/foo", "\\/model", "/compact keep", "`/model", "~/src"]) {
      expect(commandToken(s, s.length)).toBeNull();
    }
    expect(commandToken("/model/path", 6)).toBeNull();
    expect(commandToken("draft\n/mod rest", 10)).toMatchObject({ start: 6, end: 10 });
  });
  it("restricts native commands to the message start and exposes skills under both triggers", () => {
    expect(labels("/")).toEqual(["/model", "/compact", "/clear", "/review:pr", "$docs"]);
    expect(labels("earlier\n/")).toEqual(["/model", "$docs"]);
    expect(labels("text $")).toEqual(["$docs"]);
    expect(labels("/", { standalone: false })).toEqual(["/model", "$docs"]);
    expect(labels("/", { compact: false, clear: false })).toEqual(["/model", "/review:pr", "$docs"]);
  });
  it("searches names and descriptions without case sensitivity and includes argument hints", () => {
    expect(labels("/insPect")).toEqual(["/review:pr"]);
    expect(labels("/PR")).toEqual(["/review:pr"]);
    expect(labels("/unknown")).toEqual([]);
    expect(commandChoices(commandToken("/rev", 4)!, provider, options)[0].description).toContain("<number>");
  });
});
