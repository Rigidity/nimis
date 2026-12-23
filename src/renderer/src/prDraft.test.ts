import { expect, it, vi } from "vitest";
import { pick, prDraft, sendPrDraft, subscribePrDrafts, updatePrDraft } from "./prDraft";

it("keeps a draft for each PR until it's sent, also when sending fails", async () => {
  const changed = vi.fn();
  const stop = subscribePrDrafts(changed);
  pick("t o/r#1", ["a", "b"], true);
  pick("t o/r#1", ["b"], false);
  updatePrDraft("t o/r#1", { note: "Look" });
  pick("t o/r#2", ["c"], true);
  expect(changed).toHaveBeenCalledTimes(4);
  expect(prDraft("t o/r#1")).toEqual({ selected: new Set(["a"]), note: "Look", busy: false });

  await expect(sendPrDraft("t o/r#1", () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
  expect(prDraft("t o/r#1")).toEqual({ selected: new Set(["a"]), note: "Look", busy: false });

  await sendPrDraft("t o/r#1", async (note) => {
    expect(note).toBe("Look");
    expect(prDraft("t o/r#1").busy).toBe(true);
  });
  expect(prDraft("t o/r#1")).toEqual({ selected: new Set(), note: "", busy: false });
  expect([...prDraft("t o/r#2").selected]).toEqual(["c"]);
  stop();
});
