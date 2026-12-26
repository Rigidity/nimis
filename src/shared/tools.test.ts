import { describe, expect, it } from "vitest";
import { toolSubject, toolSummary } from "./tools";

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
});
