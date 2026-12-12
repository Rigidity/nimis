import { describe, expect, it } from "vitest";
import { PATCH_TOOL, patchText, toolSubject, toolSummary } from "./tools";

describe("patches", () => {
  const input = {
    changes: [
      { path: "src/a.ts", kind: "update", movePath: "src/b.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "src/new.ts", kind: "add", diff: "hello\n" },
      { path: "src/old.ts", kind: "delete", diff: "" },
    ],
  };

  it("names the files a patch changes, the first as its summary", () => {
    expect(toolSubject(input)).toBe("src/a.ts\nsrc/new.ts\nsrc/old.ts");
    expect(toolSummary(input)).toBe("src/a.ts");
  });

  it("shows each file's diff under a line saying what happens to it", () => {
    expect(patchText(PATCH_TOOL, input)).toBe("*** Update src/a.ts → src/b.ts\n@@ -1 +1 @@\n-a\n+b\n*** Add src/new.ts\nhello\n*** Delete src/old.ts");
    expect(patchText("Bash", input)).toBeUndefined();
    expect(patchText(PATCH_TOOL, { command: "ls" })).toBeUndefined();
  });
});
