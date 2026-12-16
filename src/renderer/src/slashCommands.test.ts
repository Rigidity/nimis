import { describe, expect, it } from "vitest";
import { checkCommand, choiceIndex, commandChoices, commandToken } from "./slashCommands";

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
  it("keeps the highlighted model across refreshes and clears a removed choice", () => {
    const rows = ["nova", "sol"].map(model => ({ model, label: model, description: "" }));
    expect(choiceIndex(rows, "sol")).toBe(1);
    expect(choiceIndex(rows.reverse(), "sol")).toBe(0);
    expect(choiceIndex(rows.slice(1), "sol")).toBe(-1);
  });
  it("stacks Claude commands and Codex skills, keeping built-ins compact and full descriptions searchable", () => {
    const description = "Detailed instructions ".repeat(40) + "appendix";
    const catalog = [...provider, { name: "context", description: "Show usage" }, { name: "long", description }];
    const rows = commandChoices(commandToken("/", 1)!, catalog, options);
    expect(rows.filter(row => row.stackDescription).map(row => row.label)).toEqual(["/review:pr", "$docs", "/long"]);
    expect(commandChoices(commandToken("/appendix", 9)!, catalog, options)).toMatchObject([{ label: "/long", description }]);
  });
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
  it("keeps unsupported arguments, attachments and local actions out of provider sends", () => {
    expect(() => checkCommand("/compact keep this", "codex", true, false)).toThrow(/without instructions/);
    expect(() => checkCommand("/compact keep this", "claude", true, false)).not.toThrow();
    expect(() => checkCommand("/compact", "claude", true, true)).toThrow(/attachments/);
    expect(() => checkCommand("/compact", "codex", false, false)).toThrow(/Start/);
    for (const local of ["/clear", "/model"]) expect(() => checkCommand(local, "claude", true, false)).toThrow(/menu/);
    for (const path of ["/model/file", "/clear.txt", "about /compact"]) expect(() => checkCommand(path, "codex", true, false)).not.toThrow();
  });
  it("searches names and descriptions without case sensitivity and includes argument hints", () => {
    expect(labels("/insPect")).toEqual(["/review:pr"]);
    expect(labels("/PR")).toEqual(["/review:pr"]);
    expect(labels("/unknown")).toEqual([]);
    expect(commandChoices(commandToken("/rev", 4)!, provider, options)[0].description).toContain("<number>");
  });
});
