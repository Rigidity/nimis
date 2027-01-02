// Images on dashboard questions, choices and results: where an agent can take one from, keeping it through edits, and
// which of a thread's earlier ones can be used again. Each is copied to the files of the thread that asks (see images.ts).

import { existsSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { DASHBOARD_LIMITS, type DashboardItem, type QuestionImage } from "@shared/dashboard";
import { canPreviewLocalImage, isViewedImage, localLinkPath } from "@shared/localLink";
import { toolLabel } from "@shared/tools";
import { importedMessage, type StoredEvent, type Thread } from "@shared/types";
import { agentTime } from "./agentTime";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { fileOwners, PRIVATE_OWNER } from "./fileOwners";
import { imageName, type ImageFiles } from "./images";
import { MAX_PREVIEW_IMAGE, readImageFile } from "./localLink";

// @prompt Dashboard image arguments
export const dashboardImage = z.strictObject({
  path: z.string().min(1).optional().describe(`A PNG, JPEG, GIF or WebP file on this computer, up to ${MAX_PREVIEW_IMAGE / 1024 ** 2} MB, by its absolute path. Works in any turn, and you don't need to open it first. Nimis keeps a copy. For an image from earlier in this thread without a file you know, current_thread with images lists paths.`),
  source: z.enum(["attachment", "tool"]).optional().describe("Instead of path, with number. Only for the main agent, in a turn started by a message: images attached to that message, or returned by your completed tools since."),
  number: z.number().int().positive().optional().describe("With source: which image, from 1 in conversation order. Use path if you aren't sure."),
  alt: z.string().trim().min(1).max(DASHBOARD_LIMITS.alt).describe("Describe the relevant visual difference for someone who can't see it. Leave out secrets."),
}).nullable().optional().describe("An image to show, given by path. Use only images safe for the dashboard. Keep the text understandable alone. On update, omit to keep the current one, or pass null to remove it.");
// @endprompt
export type ImageInput = z.infer<typeof dashboardImage>;

/** An image an agent chose: the name it's saved under, and its data while that's still to be done. */
interface Picked {
  file: string;
  from?: string[];
  data?: { mediaType: string; data: string };
}

/** What a call's images turned out to be, by the argument each was given as. */
export type PickedImages = Map<object, Picked | Error>;

interface Found {
  at: number;
  name: string;
  from: "attachment" | "tool" | "dashboard";
  path: () => string | null;
}

export class QuestionImages {
  constructor(private readonly backend: Backend, private readonly store: Store, private readonly files: ImageFiles | null) {}

  /**
   * Finds the images a call names, before anything else it does: reading a file takes a moment, in which the turn
   * can move on, so numbers are looked up first. Never throws. An image that can't be had is an Error for `chosen`.
   */
  async pick(threadId: string, inputs: ImageInput[]): Promise<PickedImages> {
    const picked: PickedImages = new Map();
    await Promise.all(inputs.map(async (input) => {
      if (!input) return;
      try {
        picked.set(input, await this.find(threadId, input));
      } catch (err) {
        picked.set(input, err instanceof Error ? err : new Error(String(err)));
      }
    }));
    return picked;
  }

  private find(threadId: string, { path, source, number }: NonNullable<ImageInput>): Picked | Promise<Picked> {
    if (path !== undefined) {
      if (source !== undefined || number !== undefined) throw new Error("Give path, or source with number, not both.");
      return this.read(threadId, path);
    }
    if (!source || !number) throw new Error("Give the image's path, or source with number.");
    return this.backend.numberedImage(threadId, source, number);
  }

  private async read(threadId: string, given: string): Promise<Picked> {
    // @prompt Dashboard image path errors
    if (/^(?:https?|data|blob):/i.test(given)) throw new Error("Give a file on this computer. Download an image from the web first.");
    if (!pathsFor(given, this.store.getThread(threadId)?.cwd).length) throw new Error("Give the file's absolute path.");
    const path = this.localFile(threadId, given);
    if (!path) throw new Error("The file is missing or can't be read. If it was temporary, it may have been deleted. current_thread with images lists the ones this thread still has.");
    // @endprompt
    const real = await realpath(path);
    const data = await readImageFile(real);
    // One of Nimis's own copies also belongs to whoever it was copied from.
    const owners = [...fileOwners(this.backend, this.store, real, threadId), ...(this.files?.origin(real) ?? [])].filter((id) => id !== threadId);
    const from = [...new Set(owners.map((id) => (this.store.isLocalOnly(id) ? PRIVATE_OWNER : id)))];
    return { file: imageName(data.mediaType, data.data)!, data, ...(from.length && { from }) };
  }

  /** Where a file an agent named is, or null if it's gone. */
  private localFile(threadId: string, given: string): string | null {
    return pathsFor(given, this.store.getThread(threadId)?.cwd).find((p) => existsSync(p)) ?? null;
  }

  /** The image an argument named, for the item. Throws what was wrong with it, and with which one. */
  chosen(picked: PickedImages, input: NonNullable<ImageInput>, alt: string, option: string | null): QuestionImage {
    const found = picked.get(input);
    if (!found) throw new Error("The image wasn't read. Try again.");
    if (found instanceof Error) throw new Error(`${option ? `Image for "${option}"` : "Image"}: ${found.message} Nothing was changed.`);
    return { file: found.file, alt, option, ...(found.from && { from: found.from }) };
  }

  /**
   * Makes a change to an item and saves the images it shows, which `picked` still holds. If any can't be written, undoes
   * the item and only the files this call created, keeping a retry possible.
   */
  save(threadId: string, picked: PickedImages, change: () => DashboardItem): DashboardItem {
    const created: string[] = [];
    try {
      return this.store.dashboard.atomic(() => {
        const item = change();
        for (const image of picked.values()) {
          // `chosen` has thrown for an Error. One without data is saved already.
          if (image instanceof Error || !image.data) continue;
          const { file, data, from } = image;
          const existing = this.files?.path(threadId, file);
          if (!this.files || this.files.save(threadId, data.mediaType, data.data) !== file)
            throw new Error("Could not save the dashboard image. Retry or omit it.");
          if (!existing) created.push(file);
          if (from) this.files.saveOrigin(threadId, file, from);
        }
        return item;
      });
    } catch (error) {
      for (const file of created) this.files!.remove(threadId, file);
      throw error;
    }
  }

  status(threadId: string | null, image: QuestionImage | undefined): "none" | "saved" | "unavailable" {
    return !image ? "none" : this.path(threadId, image) ? "saved" : "unavailable";
  }

  path(threadId: string | null, image: QuestionImage): string | null {
    return (threadId && this.files?.path(threadId, image.file)) || null;
  }

  /** Gives the thread that replaced another, and has its items now, the images they show. */
  handOver(from: string, to: string): void {
    this.files?.shareImages(from, to, this.itemsOf(to).flatMap((item) => (item.images ?? []).map((i) => i.file)));
  }

  private itemsOf(threadId: string): DashboardItem[] {
    return [...this.store.dashboard.open({ threadId }), ...this.store.dashboard.closed(threadId)];
  }

  /**
   * The thread's latest images that still have a file, newest first, each once: attached to its messages, returned by its
   * tools or its sub-agents', or put on the dashboard. A fork's conversation starts with its source's, so those count too.
   * `missing` is how many of those passed over have none that can be used.
   */
  list(threadId: string, count: number) {
    // Those of one message or result are in order too.
    const found = this.collect(threadId).reverse().sort((a, b) => b.at - a.at);
    const images: { path: string; name: string; from: Found["from"]; at: string }[] = [];
    const seen = new Set<string>();
    let missing = 0;
    for (const { at, name, from, path: find } of found) {
      if (images.length === count) break;
      const path = find();
      if (!path || (statSync(path, { throwIfNoEntry: false })?.size ?? Infinity) > MAX_PREVIEW_IMAGE) missing++;
      else if (!seen.has(path)) {
        seen.add(path);
        images.push({ path, name, from, at: agentTime(at) });
      }
    }
    // @prompt Images of a fork whose source is gone
    const note = this.sourceGone(threadId) && { note: "This thread's source was deleted, and its images with it. Only files attached to its messages are left." };
    // @endprompt
    return { images, ...(missing && { missing }), ...note };
  }

  private sourceGone(threadId: string): boolean {
    const source = this.store.getThread(threadId)?.forkedFrom?.threadId;
    return !!source && (!this.store.getThread(source) || this.sourceGone(source));
  }

  private collect(threadId: string, through = Infinity): Found[] {
    const thread = this.store.getThread(threadId);
    if (!thread) return [];
    const fork = thread.forkedFrom;
    const source = fork && this.store.getThread(fork.threadId);
    const found = source ? this.collect(source.id, fork.seq) : this.copies(thread);
    const calls = new Map<string, { name: string; path: unknown }>();
    for (const stored of this.store.listEvents(threadId)) if (stored.seq <= through) found.push(...this.inEvent(threadId, stored, calls));
    if (through < Infinity) return found;
    for (const item of this.itemsOf(threadId)) {
      for (const { file, alt } of item.images ?? []) found.push({ at: item.updatedAt, name: alt, from: "dashboard", path: () => this.files?.path(threadId, file) ?? null });
    }
    return found;
  }

  /** What a fork keeps of its source's attachments, which outlasts that one. */
  private copies({ id, forkedFrom, createdAt }: Thread): Found[] {
    return (forkedFrom?.files ?? []).filter((path) => canPreviewLocalImage(path)).map((path) =>
      ({ at: createdAt, name: path.split("/").at(-1)!, from: "attachment", path: () => this.files?.attachedFile(id, path) ?? null }));
  }

  private inEvent(threadId: string, { at, event: stored }: StoredEvent, calls: Map<string, { name: string; path: unknown }>): Found[] {
    const event = importedMessage(stored);
    if (event?.kind === "reply") {
      for (const b of event.blocks) if (b.type === "tool") calls.set(b.id, { name: b.name, path: (b.input as { file_path?: unknown } | null)?.file_path });
    }
    if (event?.kind === "user") {
      return (event.attachments ?? []).flatMap((a): Found[] => {
        if (a.kind === "image") return [{ at, name: a.name, from: "attachment", path: () => this.files?.path(threadId, a.file) ?? null }];
        return canPreviewLocalImage(a.name) ? [{ at, name: a.name, from: "attachment", path: () => this.files?.attachedFile(threadId, a.path) ?? null }] : [];
      });
    }
    if (event?.kind !== "tool-results") return [];
    return event.results.flatMap((r): Found[] => {
      const call = calls.get(r.toolId);
      const read = call?.name === "Read" && typeof call.path === "string" ? call.path : null;
      const name = read?.split("/").at(-1) || (call ? toolLabel(call.name) : "Tool result");
      const saved = (r.images ?? []).map(({ mediaType, file, data }): Found => ({ at, name, from: "tool",
        // Events from before Nimis kept images in files hold the image itself.
        path: () => { const kept = file ?? (data ? this.files?.save(threadId, mediaType, data) : null); return kept ? this.files?.path(threadId, kept) ?? null : null; } }));
      // Codex says only which file it looked at, which may have changed since.
      const viewed = !saved.length && !r.isError && read && isViewedImage(r.text);
      return viewed ? [{ at, name, from: "tool", path: () => this.localFile(threadId, read) }] : saved;
    });
  }
}

/** The files a path can mean: as the filesystem has it, or as a reply would write it, with %20 for a space. */
export function pathsFor(given: string, cwd?: string): string[] {
  if (/^file:/i.test(given)) return [localLinkPath(given)].filter((p) => p !== null);
  const full = given.startsWith("~/") ? join(homedir(), given.slice(2)) : given.startsWith("/") || !cwd ? given : resolve(cwd, given);
  if (!full.startsWith("/") || full.includes("\0")) return [];
  const decoded = given.includes("%") ? localLinkPath("file://" + full) : null;
  return [full, ...(decoded && decoded !== full ? [decoded] : [])];
}

/**
 * The images an updated question shows: those the call gives, and otherwise the ones it had. A choice keeps the image of
 * the one with its label, or the label it says it had. `dropped` are the labels of choices that took an image with them.
 */
export function keptImages(before: readonly QuestionImage[], asked: { label: string; was?: string; image: QuestionImage | null | undefined }[], same: (a: string, b: string) => boolean) {
  const old = asked.map(({ label, was }) => {
    // A label another choice had goes with that one.
    if (was === undefined && asked.some((o) => o.was !== undefined && same(o.was, label))) return undefined;
    return before.find((i) => i.option !== null && same(i.option, was ?? label));
  });
  const images = asked.flatMap(({ label, image }, i): QuestionImage[] => {
    const kept = old[i];
    return image ? [image] : image === null || !kept ? [] : [{ ...kept, option: label }];
  });
  return { images, dropped: before.filter((i) => i.option !== null && !old.includes(i)) };
}
