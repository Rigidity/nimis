import { z } from "zod";
import type { DefineTool } from "./mcp";

const slotId = z.string().trim().min(1).describe("The slot's id, from request_slot or list_slots.");

/** Tools for taking turns at heavy builds and tests (see slots.ts). Offered only while Settings.buildSlots is set. */
export function slotTools(define: DefineTool) {
  return {
    request_slot: define({
      description:
        "Waits for a build slot, then returns its id. The user limits how many heavy builds and test runs threads run at once on this machine; call this before a full build, a full test suite or anything else that loads the machine for a while, and run it once you have the slot. Skip it for quick commands. Hold one slot at a time. Release it with release_slot as soon as the command finishes. Nimis also frees it when your turn ends, unless a background task you started after getting it still runs.",
      shape: {
        label: z.string().trim().min(1).max(200).describe('What you\'ll run, like "npm test" or "cargo build --release".'),
        resource: z.string().trim().min(1).max(100).optional().describe('Something only one holder may use at a time, like "ios-simulator" or "port 5173". Others needing it wait even if slots are free.'),
      },
      run: async ({ backend, self, call }, args) => {
        const id = await backend.requestSlot(self, args.label, args.resource ?? null, call.signal);
        return { slotId: id, note: "Run the command now, then release_slot." };
      },
    }),
    release_slot: define({
      description: "Gives back a build slot you hold, or withdraws a request still waiting, so the next thread can start. The assistant can also free another thread's slot, only when the user asks (a slot kept after its thread's turn, say).",
      shape: { slotId },
      run: ({ backend, self }, args) => {
        const freed = backend.getThread(self)?.assistant ? backend.slots.releaseAny(args.slotId) : backend.slots.release(self, args.slotId);
        if (!freed) throw new Error("This thread has no slot with that id. It may already have been freed.");
        return "Released.";
      },
    }),
    list_slots: define({
      description: "Shows the build slot limit, which threads hold slots and what for (keptAfterTurn: its thread isn't working, but a background task it started still runs), and the queue in the order slots will go, with why each request waits.",
      shape: {},
      readOnly: true,
      run: ({ backend }) => {
        const state = backend.slots.state();
        return { ...state, held: state.held.map((h) => (backend.slotKeptAfterTurn(h.threadId) ? { ...h, keptAfterTurn: true } : h)) };
      },
    }),
    prioritize_slot: define({
      description: "Assistant only. Moves a waiting slot request to the front of the queue, when the user wants that thread's build or tests to go next.",
      shape: { slotId },
      run: ({ backend, self }, args) => {
        if (!backend.getThread(self)?.assistant) throw new Error("Assistant only.");
        if (!backend.slots.prioritize(args.slotId)) throw new Error("No request with that id is waiting. list_slots shows the queue.");
        return "Moved to the front.";
      },
    }),
  };
}
