import { describe, expect, it } from "vitest";
import { diffBody } from "./ChangesPanel";

describe("diffBody", () => {
  it("drops git's header lines and keeps the hunks", () => {
    const diff = "diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n";
    expect(diffBody(diff)).toBe("@@ -1 +1 @@\n-one\n+two");
  });

  it("keeps git's summary for a binary file or a rename with no hunks", () => {
    expect(diffBody("diff --git a/x b/x\nindex 1..2\nBinary files a/x and b/x differ\n")).toBe("Binary files a/x and b/x differ");
    expect(diffBody("diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n")).toBe("similarity index 100%\nrename from x\nrename to y");
  });
});
