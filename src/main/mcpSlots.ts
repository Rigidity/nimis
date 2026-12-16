import { z } from "zod";
import type { Backend } from "./backend";
import type { DefineTool } from "./mcp";

const slotId = z.string().trim().min(1).describe("The slot's id, from request_slot or list_slots.");

function slotOwner(backend: Backend, threadId: string) {
  const thread = backend.getThread(threadId);
  return { title: thread?.title, project: backend.listProjects().find(p => p.id === thread?.projectId)?.name };
}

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
      description: "Gives back a build slot you hold, or withdraws a request still waiting, so the next thread can start. Freeing someone else's slot requires direct user approval.",
      shape: { slotId },
      run: async ({ backend, self, call }, args) => {
        backend.activeCaller(self);
        const state = backend.slots.state();
        const slot = [...state.held, ...state.waiting].find(s => s.slotId === args.slotId);
        if (!slot) throw new Error("This thread has no slot with that id. It may already have been freed.");
        if (slot.threadId !== self) {
          const phase = "heldSince" in slot ? "held" : "waiting";
          await backend.confirmSharedChange(self, "release_slot", { phase, ...slotOwner(backend, slot.threadId), ...slot }, call.signal);
          if (!backend.slots.state()[phase].some(s => s.slotId === slot.slotId)) {
            throw new Error("Slot changed. Check list_slots and request approval again.");
          }
        }
        if (!backend.slots.release(slot.threadId, args.slotId)) throw new Error("Slot already freed.");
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
      description: "With direct user approval, moves a waiting slot request to the front of the queue, when the user wants that thread's build or tests to go next.",
      shape: { slotId },
      run: async ({ backend, self, call }, args) => {
        const slot = backend.slots.state().waiting.find(s => s.slotId === args.slotId);
        if (!slot) throw new Error("No request with that id is waiting.");
        await backend.confirmSharedChange(self, "prioritize_slot", { ...slotOwner(backend, slot.threadId), ...slot }, call.signal);
        if (!backend.slots.prioritize(args.slotId)) throw new Error("No request with that id is waiting. list_slots shows the queue.");
        return "Moved to the front.";
      },
    }),
  };
}
