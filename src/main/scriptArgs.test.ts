import { expect, it } from "vitest";
import { scriptArgs } from "./scriptArgs";

it("leaves out the -- pnpm passes on, also after the script's own options", () => {
  expect(scriptArgs(["node", "relaunch.ts", "--", "main", "--force"])).toEqual(["main", "--force"]);
  expect(scriptArgs(["node", "server.ts", "--fake", "--", "--dir", "d"])).toEqual(["--fake", "--dir", "d"]);
  expect(scriptArgs(["node", "efficiency.ts"])).toEqual([]);
});
