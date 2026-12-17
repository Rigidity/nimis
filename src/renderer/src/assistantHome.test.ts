import { expect, it } from "vitest";
import { defaultAssistantHome } from "./assistantHome";

it("recognizes a lone legacy home without promoting a secondary profile", () => {
  const homes = [{ id: "project", assistant: false }, { id: "assistant", assistant: true }];
  expect(defaultAssistantHome(homes, {})).toBe("assistant");
  expect(defaultAssistantHome(homes, { assistantProfiles: true })).toBeUndefined();
  expect(defaultAssistantHome([...homes, { id: "second", assistant: true }], {})).toBeUndefined();
  expect(defaultAssistantHome([...homes, { id: "main", assistant: true, defaultAssistant: true }], { assistantProfiles: true })).toBe("main");
});
