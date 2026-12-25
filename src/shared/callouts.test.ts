import { expect, it } from "vitest";
import { replyBrief } from "./brief";
import { replyHeadline } from "./headline";
import { speakableText } from "./speakable";

it("says a callout's name instead of its marker, in the same sentence", () => {
  for (const start of ["> [!WARNING]\n> ", "> [!WARNING]\r\n> ", "> [!WARNING]  \n> ", "> [!WARNING]\\\n> ", "> [!WARNING]\n>\n> "]) {
    const reply = `${start}The backup failed.\n\nRun it again.`;
    expect(speakableText(reply), start).toBe("Warning: The backup failed.\n\nRun it again.");
    expect(replyHeadline(reply), start).toBe("Warning: The backup failed.");
  }
  expect(speakableText("> [!TIP]\n> - one\n> - two")).toBe("Tip:\n\none.\n\ntwo.");
  expect(speakableText("> [!NOTE] on one line")).toContain("[!NOTE] on one line");
});

it("keeps a callout's name with it in a spoken brief", () => {
  const rest = "All of the tests pass on this computer. ".repeat(6);
  const brief = replyBrief(`The records are ready to go.\n\n> [!CAUTION]\n> Please confirm the deletion.\n\n${rest}`);
  expect(brief.required).toContain("Caution: Please confirm the deletion.");
  expect(brief.rest).not.toContain("Caution");
});

it("sees past a callout's name to a label or filler", () => {
  const rest = "All of the tests pass on this computer. ".repeat(6);
  expect(replyBrief(`> [!IMPORTANT]\n> **Decision needed.** Ship now or wait.\n\n${rest}`).required).toEqual(["Ship now or wait."]);
  expect(replyHeadline("> [!NOTE]\n> Done. The deploy is live.")).toBe("The deploy is live.");
});
