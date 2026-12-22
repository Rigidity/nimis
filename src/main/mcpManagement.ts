import { z } from "zod";
import { EFFORT_LEVELS, PERMISSION_VALUES, permissionWithin, type PermissionMode } from "@shared/types";
import { PROVIDER_IDS } from "@shared/providers";
import { withSenderNote } from "@shared/threadRefs";
import type { Backend } from "./backend";
import type { DefineTool } from "./mcp";

const effort = z.enum(EFFORT_LEVELS.map(e => e.value));
const mode = z.enum(PERMISSION_VALUES);
const text = z.string().trim().min(1);
export const threadChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("permission"), permissionMode: mode }),
  z.strictObject({ action: z.literal("model"), model: text, effort: effort.optional() }),
  z.strictObject({ action: z.literal("effort"), effort }),
  z.strictObject({ action: z.literal("provider"), provider: z.enum(PROVIDER_IDS), model: text.optional(), effort: effort.optional() }),
  z.strictObject({ action: z.literal("delete"), removeWorktree: z.boolean() }),
  z.strictObject({ action: z.literal("compact") }),
  z.strictObject({ action: z.literal("fork"), seq: z.number().int().positive(), prompt: text }),
  z.strictObject({ action: z.literal("autoReview"), pr: text, enabled: z.boolean() }),
]);

/** `remote` is a caller on a paired desktop, whose Mac checked it. */
export async function applyThreadChange(b: Backend, self: string, id: string, change: z.infer<typeof threadChange>, userRequested: boolean, remote?: { device?: string; permissionMode: PermissionMode }, signal?: AbortSignal) {
  const paired = remote?.permissionMode;
  const ceiling = paired ?? b.activeCaller(self, true).permissionMode;
  const t = b.getThread(id);
  if (!t || t.assistant || ceiling === "plan" || (self === id && change.action === "delete")) throw new Error("Thread unavailable.");
  if (!permissionWithin(change.action === "permission" ? change.permissionMode : t.permissionMode, ceiling))
    throw new Error("Exceeds the caller's permission mode.");
  if (!userRequested) {
    if (change.action !== "model" && change.action !== "effort") throw new Error("Only on the user's explicit request (userRequested).");
    b.checkWorkerModelChange(self, id, change, remote);
  }
  switch (change.action) {
    case "permission": await b.setPermissionMode(id, change.permissionMode); break;
    case "model": {
      const { model } = t;
      await b.setModel(id, change.model);
      if (!change.effort) break;
      try {
        await b.setEffort(id, change.effort);
      } catch (error) {
        // The two were checked together, so don't leave half of them.
        if (model) await b.setModel(id, model).catch(() => {});
        const now = b.getThread(id);
        throw new Error(`${error instanceof Error ? error.message : error} The thread is on ${now?.model ?? "its default model"} at ${now?.effort} effort.`);
      }
      break;
    }
    case "effort": await b.setEffort(id, change.effort); break;
    case "provider": {
      if (self === id) throw new Error("A thread can't switch its own provider while its turn runs. The user can use Continue in the thread's More actions menu, or ask from another thread.");
      const { action: _, ...to } = change;
      await b.switchProvider(id, to);
      const { provider, model, effort, permissionMode } = b.getThread(id)!;
      return { threadId: id, provider, model, effort, permissionMode };
    }
    case "delete": return { deleted: id, ...await b.deleteThread(id, change.removeWorktree) };
    case "compact":
      b.sendMessage(id, "/compact", self);
      return "Submitted /compact. Check the thread and queue for completion.";
    case "fork": {
      if (paired) throw new Error("Fork on the owning desktop. A fork requires a local parent session.");
      const child = await b.createThread({ projectId: t.projectId, fork: { threadId: id, seq: change.seq },
        permissionMode: t.permissionMode, prompt: withSenderNote(change.prompt, self) }, self, [], undefined, undefined, { recheck: b.turnGuard(self, signal) });
      return { id: child.id, status: child.status };
    }
    case "autoReview": {
      const link = t.links.find(l => l.kind === "github-pr" && l.ref.toLowerCase() === change.pr.toLowerCase());
      if (!link) throw new Error("Choose a linked PR by owner/repo#number.");
      await b.setAutoReview(id, link.id, change.enabled);
      break;
    }
  }
  return { threadId: id, ...change };
}

const projectChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("remove") }),
  z.strictObject({ action: z.literal("update"), name: text.optional(), setupScript: z.string().optional(),
    defaults: z.strictObject({ model: text.max(200).optional(), effort: effort.optional(), permissionMode: mode.optional(),
      workspace: z.enum(["worktree", "local"]).optional() }).optional() }),
]);

export function managementTools(def: DefineTool) {
  return {
    manage_thread: def({
      description: "Only on explicit request (userRequested), except the model or effort of an idle worker you started, within the user's worker model rules. Change an ordinary thread's mode, model or effort, continue it on another provider (idle only, same worktree and timeline), compact it, toggle automatic re-review for owner/repo#number, fork a completed reply by get_events seq (paid worktree), or permanently delete it. Choose removeWorktree explicitly.",
      destructive: true,
      shape: { threadId: text, change: threadChange, userRequested: z.boolean().optional()
        .describe("When the user asked for this change. Required for all but a model or effort the worker model rules allow.") },
      run: async ({ backend, self, call }, { threadId, change, userRequested = false }) => {
        backend.checkManagementCaller(self);
        const paired = backend.desktops.pairedTarget(threadId);
        if (paired) return backend.desktops.managePaired(self, paired, change, userRequested);
        return applyThreadChange(backend, self, threadId, change, userRequested, undefined, call.signal);
      },
    }),
    manage_project: def({
      description: "Only on explicit request from a local session. Inbound assignments cannot administer projects. Update a local repository name, setup script (runs in future worktrees) or defaults (replaces all overrides). Remove permanently deletes all its Nimis threads and schedules. Keeps repository files. For Beads use change_settings.",
      destructive: true,
      shape: { projectId: text, change: projectChange, userRequested: z.literal(true) },
      run: async ({ backend, self }, { projectId, change }) => {
        const caller = backend.checkManagementCaller(self);
        if (backend.desktops.inbound(self)) throw new Error("Manage projects from a local session on the owning desktop.");
        const project = backend.listProjects().find(p => p.id === projectId && !p.assistant);
        if (!project) throw new Error("Choose a registered repository.");
        if (change.action === "remove") {
          if (caller.projectId === projectId) throw new Error("Remove the caller's project from another project.");
          try {
            await backend.removeProject(projectId);
          } catch {
            // A project may have local-only threads, invisible to the caller.
            throw new Error("Project cannot be removed.");
          }
          return { removed: projectId };
        }
        const { action, ...patch } = change;
        if (patch.defaults && !permissionWithin(patch.defaults.permissionMode ?? backend.getSettings().defaultPermissionMode, caller.permissionMode))
          throw new Error("Project defaults exceed caller permissions.");
        backend.updateProject(projectId, patch);
        return { projectId, action };
      },
    }),
  };
}
