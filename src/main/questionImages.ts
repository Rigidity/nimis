// Images on dashboard questions, choices and results: where an agent can take one from, keeping it through edits, and
// which of a thread's earlier ones can be used again. Each is copied to the files of the thread that asks (see images.ts).

import { existsSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { DASHBOARD_LIMITS, type DashboardItem, type QuestionImage } from "@shared/dashboard";
import { canPreviewLocalImage, isViewedImage, localLinkPath } from "@shared/localLink";
import { toolLabel } from "@shared/tools";
import { base64Bytes, importedMessage, type StoredEvent, type Thread } from "@shared/types";
import { agentTime } from "./agentTime";
import { sniffImageType } from "./attachments";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { fileOwners } from "./fileOwners";
import { imageName, type ImageFiles, ORIGIN } from "./images";
import { MAX_PREVIEW_IMAGE, NOT_IMAGE, readImageFile, TOO_LARGE } from "./localLink";

// @prompt Dashboard image arguments
export const dashboardImage = z.strictObject({
  path: z.string().min(1).optional().describe(`A PNG, JPEG, GIF or WebP file on this computer, up to ${MAX_PREVIEW_IMAGE / 1024 ** 2} MB, by its absolute path. Works in any turn, without opening it first, if Nimis can confirm you may read it. If it can't, the error says what to do. Nimis keeps a copy. For an image from earlier in this thread without a file you know, current_thread with images lists paths.`),
  source: z.enum(["attachment", "tool"]).optional().describe("Instead of path, with number. Only for the main agent, in a turn started by a message: images attached to that message, or returned by your completed tools since. In functions.exec, forward images with image(...) and finish that call first."),
  number: z.number().int().positive().optional().describe("With source: which image, from 1 in conversation order. Use path if you aren't sure."),
  alt: z.string().trim().min(1).max(DASHBOARD_LIMITS.alt).describe("Describe the relevant visual difference for someone who can't see it. Leave out secrets."),
}).nullable().optional().describe("An image to show, given by path. Use only images safe for the dashboard. Keep the text understandable alone. On update, omit to keep the current one, or pass null to remove it.");
// @endprompt
export type ImageInput = z.infer<typeof dashboardImage>;

/** An image an agent chose: the name it's saved under, and its data while that's still to be done. By path, also whose it is. */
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
  private readonly reading = new Map<string, Promise<PickedImages>>();

  constructor(private readonly backend: Backend, private readonly store: Store, private readonly files: ImageFiles | null) {}

  /**
   * Finds the images a call names, before anything else it does: reading a file takes a moment, in which the turn
   * can move on, so numbers are looked up first. Never throws. An image that can't be had is an Error for `chosen`.
   */
  pick(threadId: string, inputs: ImageInput[]): Promise<PickedImages> {
    const picked: PickedImages = new Map();
    const reads = inputs.map(async (input) => {
      if (!input) return;
      try {
        picked.set(input, await this.find(threadId, input));
      } catch (err) {
        picked.set(input, err instanceof Error ? err : new Error(String(err)));
      }
    });
    // A thread's calls go on in the order it made them, however long each one's files take.
    const next = Promise.all([this.reading.get(threadId), ...reads]).then(() => {
      if (this.reading.get(threadId) === next) this.reading.delete(threadId);
      return picked;
    });
    this.reading.set(threadId, next);
    return next;
  }

  private find(threadId: string, { path, source, number }: NonNullable<ImageInput>): Picked | Promise<Picked> {
    if (path !== undefined) {
      if (source !== undefined || number !== undefined) throw new Error("Give path, or source with number, not both.");
      return this.read(threadId, path);
    }
    if (!source || !number) throw new Error("Give the image's path, or source with number. current_thread with images lists paths, also of those on the dashboard. To keep one as it is, leave image out.");
    return this.backend.numberedImage(threadId, source, number);
  }

  private async read(threadId: string, given: string): Promise<Picked> {
    // @prompt Dashboard image path errors
    if (/^(?:https?|data|blob):/i.test(given)) throw new Error("Give a file on this computer. Download an image from the web first.");
    const paths = pathsFor(given, this.store.getThread(threadId)?.cwd);
    if (!paths.length) throw new Error("Give the file's absolute path.");
    const path = paths.find((p) => existsSync(p));
    if (!path) throw new Error("The file is missing or can't be read. If it was temporary, it may have been deleted. current_thread with images lists the ones this thread still has.");
    // @endprompt
    const real = await realpath(path);
    const data = this.isKept(threadId, real) ? await readImageFile(real) : await this.readAsAgent(threadId, path);
    // Whose it is goes by where it really is, so a link can't have moved meanwhile.
    if ((await realpath(path).catch(() => null)) !== real) throw new Error("The file changed while Nimis read it. Try again.");
    return { file: imageName(data.mediaType, data.data)!, data, from: fileOwners(this.backend, this.store, real, threadId).filter((id) => id !== threadId) };
  }

  /** Whether it's one the thread has had already, which Nimis keeps: its own, or one from the conversation it was forked from. */
  private isKept(threadId: string, real: string): boolean {
    const kept = this.files?.kept(real);
    return !!kept && (kept.threadId === threadId || this.collect(threadId).some((found) => found.path() === kept.path));
  }

  /** An image from a file the thread's agent could read itself, going by what its session says. Nimis being able to read it doesn't count. */
  private async readAsAgent(threadId: string, path: string) {
    // Only a file, as anything else might never end.
    if (!statSync(path).isFile()) throw new Error(NOT_IMAGE);
    // @prompt Dashboard image the agent may not read
    const otherwise = "open it with your own tools first, then give the path of the copy current_thread with images lists, or source with number. If it lists this same path, Nimis saved no copy, so only source with number can work, for the main agent in a turn started by a message. If that's refused too, don't use the image and say why.";
    const data = await this.backend.readAsAgent(threadId, path, MAX_PREVIEW_IMAGE + 1).catch(() => {
      throw new Error(`Nimis couldn't check whether you may read this file, as your session gave no answer. Try the same call once more. If that fails too, ${otherwise}`);
    });
    if (data === null) throw new Error(`Nimis can't confirm that you may read this file. Your permission rules, mode, sandbox, hooks, plugins, agent or an administrator's settings may not allow it. If a rule forbids it, don't use it. Otherwise ${otherwise}`);
    // @endprompt
    if (base64Bytes(data) > MAX_PREVIEW_IMAGE) throw new Error(TOO_LARGE);
    const mediaType = sniffImageType(data);
    if (!mediaType) throw new Error(NOT_IMAGE);
    return { mediaType, data };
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
    return { file: found.file, alt, option };
  }

  /**
   * Makes a change to an item and saves the images it shows, which `picked` still holds. If any can't be written, undoes
   * the item and only the files this call created, keeping a retry possible.
   */
  save(threadId: string, picked: PickedImages, change: () => DashboardItem): DashboardItem {
    const created: string[] = [];
    const own: string[] = [];
    try {
      return this.store.dashboard.atomic(() => {
        const item = change();
        for (const image of picked.values()) {
          // `chosen` has thrown for an Error. One without data is saved already.
          if (image instanceof Error || !image.data) continue;
          const { file, data, from } = image;
          const existing = this.files?.path(threadId, file);
          if (!existing) created.push(file);
          // One the thread already had from elsewhere stays its own.
          if (from?.length && !(existing && !this.files!.origin(threadId, file).length)) this.files?.saveOrigin(threadId, file, from);
          if (from && !from.length) own.push(file);
          if (this.files?.save(threadId, data.mediaType, data.data) !== file) throw new Error("Could not save the dashboard image. Retry or omit it.");
        }
        // Only once nothing can fail any more, as an earlier note isn't put back.
        for (const file of own) this.files?.saveOrigin(threadId, file, []);
        return item;
      });
    } catch (error) {
      for (const file of created) this.files?.remove(threadId, file);
      throw error;
    }
  }

  /** Whether linked computers must not see an image, as it was copied from a hidden thread's files. */
  withheld(threadId: string | null, file: string): boolean {
    return !!threadId && !!this.files?.origin(threadId, file).some((owner) => this.backend.desktopView.hidesOwner(owner));
  }

  /** The other threads whose files an image Nimis keeps was copied from, by its real path. */
  originOf(path: string): string[] {
    // The note itself names them.
    const kept = this.files?.kept(path.endsWith(ORIGIN) ? path.slice(0, -ORIGIN.length) : path);
    return kept ? this.files!.origin(kept.threadId, basename(kept.path)) : [];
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

  /** Gives the thread an item goes to the images it shows. They're still from the files of the one that had it. */
  move({ threadId, images }: DashboardItem, to: string): void {
    if (threadId && threadId !== to) this.files?.shareImages(threadId, to, (images ?? []).map((i) => i.file), [threadId]);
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
    const thread = this.store.getThread(threadId);
    const note = !!thread && this.backend.forkSourceMissing(thread) && { note: "The thread this one was forked from was deleted. Of its images, only files attached to its messages can be left." };
    // @endprompt
    return { images, ...(missing && { missing }), ...note };
  }

  private collect(threadId: string, through = Infinity): Found[] {
    const thread = this.store.getThread(threadId);
    if (!thread) return [];
    const fork = thread.forkedFrom;
    const source = fork && this.store.getThread(fork.threadId);
    const found = source ? this.collect(source.id, fork.seq) : this.copies(thread);
    const calls = new Map<string, { name: string; path: unknown }>();
    for (const stored of this.store.listEvents(threadId)) if (stored.seq <= through) found.push(...this.inEvent(threadId, stored, calls));
    // An item changed since the fork may show what came after it.
    const until = through < Infinity ? this.store.getEvent(threadId, through)?.at ?? 0 : Infinity;
    for (const item of this.itemsOf(threadId)) {
      if (item.updatedAt > until) continue;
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
  const named = given.startsWith("~/") ? join(homedir(), given.slice(2)) : given.startsWith("/") || !cwd ? given : resolve(cwd, given);
  if (!named.startsWith("/") || named.includes("\0")) return [];
  // Without "..", which the agent's tools and the filesystem can take differently after a link.
  const full = resolve(named);
  const decoded = given.includes("%") ? localLinkPath("file://" + full) : null;
  return [full, ...(decoded && decoded !== full ? [decoded] : [])];
}
