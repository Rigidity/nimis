import { expect, test } from "vitest";
import { type CaptureCandidate, captureChoices, captureThreadId } from "@shared/captureDestination";
import { captureDefaults } from "./captureDefaults";

function candidate(id: string): CaptureCandidate {
  return {
    available: true,
    home: { id, name: "Home " + id, assistant: true },
    thread: { id: "primary-" + id, assistantId: id, projectId: id, assistant: true, settledAt: null },
  };
}

function device() {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  return { data, open: () => captureDefaults(storage) };
}

const a = candidate("a");
const b = candidate("b");
const choices = captureChoices([a, b]);

test("preview pins a home across default changes and follows its new primary", () => {
  const phone = device();
  const defaults = phone.open();
  expect(defaults.preview("voice", choices)).toBeNull();
  expect(defaults.remember("voice", choices[0])).toBe(true);
  defaults.remember("shortcut", choices[1]);
  expect([...phone.data.values()]).toEqual(["a", "b"]);
  expect(phone.open().preview("shortcut", choices)).toEqual(choices[1]);
  expect(phone.open().preview("mobileShare", choices)).toBeNull();
  expect(device().open().preview("voice", choices)).toBeNull();
  expect(defaults.preview("voice", choices, "b")).toEqual(choices[1]);
  expect(defaults.preview("voice", choices, "missing")).toBeNull();
  const preview = phone.open().preview("voice", choices);
  expect(preview).toEqual({ assistantId: "a", name: "Home a" });
  defaults.remember("voice", choices[1]);
  const next = { ...a, thread: { ...a.thread, id: "replacement" } };
  expect(captureThreadId(preview!.assistantId, () => [b, next])).toBe("replacement");
  defaults.remember("voice", null);
  expect(phone.open().preview("voice", choices)).toBeNull();
});

test.each<[string, CaptureCandidate[]]>([
  ["removed", []],
  ["ambiguous", [a, a]],
  ["access lost", [{ ...a, available: false }]],
  ["ordinary project", [{ ...a, home: { ...a.home, assistant: false } }]],
  ["private assistant", [{ ...a, home: { ...a.home, privacy: "private" } }]],
  ...[
    { assistant: false }, { assistantId: undefined }, { assistantId: "b" }, { projectId: "b" },
    { assistantDisabled: true }, { settledAt: 1 }, { privacy: "private" }, { privacy: "incognito" },
    { privacy: "unknown" },
  ].map((change): [string, CaptureCandidate[]] => [JSON.stringify(change), [{ ...a, thread: { ...a.thread, ...change } }]]),
])("%s exposes no details and stops dispatch without fallback", (_, changed) => {
  const defaults = device().open();
  defaults.remember("mobileShare", choices[0]);
  const preview = defaults.preview("mobileShare", choices)!;
  const current = [...changed, b];
  const visible = captureChoices(current);
  expect(visible).toEqual([{ assistantId: "b", name: "Home b" }]);
  expect(defaults.preview("mobileShare", visible)).toBeNull();
  expect(defaults.preview("mobileShare", visible, "b")).toEqual(choices[1]);
  expect(captureThreadId(preview.assistantId, () => current)).toBeNull();
});

test("blocked storage still allows an explicit choice", () => {
  const defaults = captureDefaults(() => { throw new Error("blocked"); });
  expect(defaults.remember("voice", choices[0])).toBe(false);
  expect(defaults.preview("voice", choices)).toBeNull();
  expect(defaults.preview("voice", choices, "b")).toEqual(choices[1]);
});
