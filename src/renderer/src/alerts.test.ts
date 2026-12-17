import { expect, it, vi } from "vitest";
import { toast } from "sonner";
import { hiddenPreview } from "@shared/attention";
import { showCatchUp } from "./alerts";

vi.mock("sonner", () => ({ toast: vi.fn() }));

it("shows one focused catch-up with only the allowed preview and leaves background delivery to the host", () => {
  const event = { type: "thread-attention", threadId: "a", reason: "finished", recap: "First\nSecond" } as const;
  showCatchUp(event, false, true);
  showCatchUp({ ...event, recap: undefined }, true, true);
  expect(toast).not.toHaveBeenCalled();
  showCatchUp(event, true, true);
  expect(toast).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: event.recap }));
  showCatchUp(event, true, false);
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: hiddenPreview }));
  showCatchUp({ type: "paired-attention", threadId: "b", status: "idle", machine: "Other", recap: true }, true, true);
  expect(toast).toHaveBeenLastCalledWith("Nimis · Catch-up", expect.objectContaining({ description: hiddenPreview }));
});
