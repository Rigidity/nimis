import { z } from "zod";
import type { Backend } from "./backend";
import { jobsPerSlot } from "./buildJobs";
import type { DefineTool } from "./mcp";
import { SLOT_RUN_MS } from "./slotRuns";
import { SLOT_RETURN_MS } from "./slots";
import { SLOT_YIELD_OR_RUN, slotYieldNote } from "./turnYields";

const slotId = z.string().trim().min(1).describe("The slot's id, from request_slot or list_slots.");
const userRequested = z.boolean().optional().describe("When the user asked for this. Skips the approval.");

function slotOwner(backend: Backend, threadId: string) {
  const thread = backend.getThread(threadId);
  return { title: thread?.title, project: backend.listProjects().find(p => p.id === thread?.projectId)?.name };
}

/** What an agent is told with its slot: how to run the command, and its share of the cores. */
export function slotGrantedNote(limit: number, cores?: number) {
  const jobs = jobsPerSlot(limit, cores);
  const share = limit > 1 ? ` Limit the run to ${jobs > 1 ? `about ${jobs} parallel jobs` : "one job at a time"}, as other slots share this computer.` : "";
  return `Run the command now, yourself, in one call. To run it in the background, use your tool's option, not & or nohup. Nimis frees the slot when a run of ${SLOT_RUN_MS / 1000} seconds or longer ends and nothing else you started since is still running. Otherwise release it yourself once the run ends: it was shorter, the user moved it to the background, or something like a dev server is still going.${share}`;
}

/** Tools for taking turns at heavy builds and tests (see slots.ts). Offered only while Settings.buildSlots is set. */
export function slotTools(define: DefineTool) {
  return {
    request_slot: define({
      description:
        `Get a slot before each heavy command, including builds and tests. One slot covers one run, which may chain commands, and is freed when that ends. Request another for the next. Write the code first and ask only when you have a command to run. Wait for the answer before running it. If none is free soon you keep your place: do other work, then ask again. If a message is waiting for your turn to end, end it instead. Ask again within ${SLOT_RETURN_MS / 60_000} minutes of your run ending or of releasing the slot and you go ahead of the line, once. A slot is also freed when your turn ends, unless background work you started with it is still running.`,
      shape: {
        label: z.string().trim().min(1).max(200).describe('What you\'ll run, like "npm test" or "cargo build --release".'),
        resource: z.string().trim().min(1).max(100).optional().describe('Something only one holder may use at a time, like "ios-simulator" or "port 5173". Others needing it wait even if slots are free.'),
      },
      run: async ({ backend, self, call }, args) => {
        const { slotId, granted, yieldAs } = await backend.requestSlot(self, args.label, args.resource ?? null, call.signal, call.toolUseId);
        if (granted) return { slotId, note: slotGrantedNote(backend.slots.state().limit ?? 1) + (yieldAs ? SLOT_YIELD_OR_RUN : "") };
        const { position, reason } = backend.slots.state().waiting.find(w => w.slotId === slotId) ?? {};
        return {
          slotId, granted: false, position, reason,
          note: yieldAs ? slotYieldNote(yieldAs === "subagent") : "Don't run the command yet. You keep your place in line, and any ahead of you that aren't asking are skipped. Do any other work first, then call request_slot again to wait until a slot is yours or a message arrives. Ending your turn gives up your place, unless a message is waiting for that.",
        };
      },
    }),
    release_slot: define({
      description: "Release a slot you won't use, or cancel a request. Nimis frees a slot when its run ends. request_slot's answer says when you must release it yourself. Other owners require direct user approval except in bypass mode or when the user asked (userRequested).",
      shape: { slotId, userRequested },
      run: async ({ backend, self, call }, args) => {
        backend.activeCaller(self);
        const state = backend.slots.state();
        const slot = [...state.held, ...state.waiting].find(s => s.slotId === args.slotId);
        if (!slot && backend.slots.wasFreed(self, args.slotId)) return "Already freed. Request another before the next heavy command.";
        if (!slot) throw new Error("This thread has no slot with that id. It may already have been freed.");
        if (slot.threadId !== self) {
          const phase = "heldSince" in slot ? "held" : "waiting";
          await backend.confirmSharedChange(self, "release_slot", { phase, ...slotOwner(backend, slot.threadId), ...slot }, call.signal, args.userRequested);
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
        await backend.confirmSharedChange(self, "prioritize_slot", { ...slotOwner(backend, slot.threadId), ...slot }, call.signal, args.userRequested);
        if (!backend.slots.prioritize(args.slotId)) throw new Error("No request with that id is waiting. list_slots shows the queue.");
        return backend.slots.has(slot.threadId) ? "Moved to the front." : "Moved to the front. Its thread gets a slot when it asks again.";
      },
    }),
  };
}
