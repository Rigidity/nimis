import { z } from "zod";
import type { Backend } from "./backend";
import type { DefineTool } from "./mcp";

const slotId = z.string().trim().min(1).describe("The slot's id, from request_slot or list_slots.");
const userRequested = z.boolean().optional().describe("When the user asked for this. Skips the approval.");

function slotOwner(backend: Backend, threadId: string) {
  const thread = backend.getThread(threadId);
  return { title: thread?.title, project: backend.listProjects().find(p => p.id === thread?.projectId)?.name };
}

/** Tools for taking turns at heavy builds and tests (see slots.ts). Offered only while Settings.buildSlots is set. */
export function slotTools(define: DefineTool) {
  return {
    request_slot: define({
      description:
        "Wait for one slot before heavy commands, including builds and tests. Run when granted and release promptly. Turn end frees it unless subsequent background work continues.",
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
      description: "Release or cancel a slot. Other owners require direct user approval except in bypass mode or when the user asked (userRequested).",
      shape: { slotId, userRequested },
      run: async ({ backend, self, call }, args) => {
        backend.activeCaller(self);
        const state = backend.slots.state();
        const slot = [...state.held, ...state.waiting].find(s => s.slotId === args.slotId);
        if (!slot) throw new Error("This thread has no slot with that id. It may already have been freed.");
        if (slot.threadId !== self) {
          const phase = "heldSince" in slot ? "held" : "waiting";
          await backend.confirmSharedChange(self, "release_slot", { phase, ...slotOwner(backend, slot.threadId), ...slot }, call.signal, undefined, args.userRequested);
          if (!backend.slots.state()[phase].some(s => s.slotId === slot.slotId)) {
            throw new Error("Slot changed. Check list_slots and request approval again.");
          }
        }
        if (!backend.slots.release(slot.threadId, args.slotId)) throw new Error("Slot already freed.");
        return "Released.";
      },
    }),
    list_slots: define({
      description: "Limit, holders and ordered wait reasons. keptAfterTurn signals ongoing background work.",
      shape: {},
      readOnly: true,
      run: ({ backend }) => {
        const state = backend.slots.state();
        return { ...state, held: state.held.map((h) => (backend.slotKeptAfterTurn(h.threadId) ? { ...h, keptAfterTurn: true } : h)) };
      },
    }),
    prioritize_slot: define({
      description: "Move a waiting request first with direct user approval except in bypass mode or when the user asked (userRequested).",
      shape: { slotId, userRequested },
      run: async ({ backend, self, call }, args) => {
        const slot = backend.slots.state().waiting.find(s => s.slotId === args.slotId);
        if (!slot) throw new Error("No request with that id is waiting.");
        await backend.confirmSharedChange(self, "prioritize_slot", { ...slotOwner(backend, slot.threadId), ...slot }, call.signal, undefined, args.userRequested);
        if (!backend.slots.prioritize(args.slotId)) throw new Error("No request with that id is waiting. list_slots shows the queue.");
        return "Moved to the front.";
      },
    }),
  };
}
