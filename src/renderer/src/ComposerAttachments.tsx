import { decodePreview, PREVIEW_BYTES } from "@shared/textPreview";
import { Paperclip, Upload } from "lucide-react";
import type { FileUIPart } from "ai";
import { toast } from "sonner";
import { type FormEvent, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ATTACHMENT_LIMIT_TEXT, type AttachmentUpload, isShownImageType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_IMAGE_BYTES } from "@shared/types";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton, PromptInputHeader, type PromptInputProps, usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { fileSize, fitImage, type PendingFile, prepareUploads } from "./attachmentFiles";
import { AttachedFile, RemoveButton } from "./Attachments";
import { ImageLightbox, Thumbnail } from "./ToolImages";

/** What a composer's PromptInput takes for attachments: their limits, and how it reports going past them. */
export const COMPOSER_ATTACHMENT_PROPS = {
  multiple: true,
  maxFiles: MAX_ATTACHMENTS,
  maxFileSize: MAX_ATTACHMENT_BYTES,
  onError: (err) => toast.error(err.code === "max_file_size" ? ATTACHMENT_LIMIT_TEXT.size : err.code === "max_files" ? ATTACHMENT_LIMIT_TEXT.count : err.message),
} satisfies Partial<PromptInputProps>;

/** How far copying a message's big files has got, in bytes, while it's sending. */
export interface UploadProgress {
  sent: number;
  total: number;
}

/**
 * The composer's files (by their blob: URLs) as uploads for `window.nimis`: big files copied in
 * pieces, reporting how far it's got, and images too big to send as images scaled down unless
 * Settings.resizeImages is off.
 */
export async function composerUploads(files: FileUIPart[], onProgress?: (progress: UploadProgress) => void): Promise<AttachmentUpload[]> {
  // Nothing copied yet: reading files and resizing images can take a moment.
  if (files.length) onProgress?.({ sent: 0, total: 0 });
  const pending = await Promise.all(
    files.map(async (f): Promise<PendingFile> => {
      const name = f.filename || "file";
      try {
        return { blob: await (await fetch(f.url)).blob(), name, mediaType: f.mediaType || "" };
      } catch {
        throw new Error(`Couldn't read ${name}.`);
      }
    }),
  );
  return pendingUploads(pending, onProgress);
}

/**
 * Sends a message with the composer's files as composerUploads makes them. If sending fails, the big
 * files already copied are deleted, since nothing will attach them.
 */
export async function sendWithUploads<T>(files: FileUIPart[], onProgress: (progress: UploadProgress) => void, send: (uploads: AttachmentUpload[]) => Promise<T>): Promise<T> {
  const uploads = await composerUploads(files, onProgress);
  try {
    return await send(uploads);
  } catch (err) {
    cancelStaged(uploads);
    throw err;
  }
}

/** Deletes the uploads among `uploads` that were copied ahead, which won't be attached now. */
export function cancelStaged(uploads: readonly { kind: string; upload?: string }[]): void {
  for (const u of uploads) if (u.kind === "staged" && u.upload) void window.nimis.cancelUpload(u.upload).catch(() => {});
}

/** Files the user attached as uploads for `window.nimis`, as composerUploads makes them. */
export async function pendingUploads(pending: PendingFile[], onProgress?: (progress: UploadProgress) => void): Promise<AttachmentUpload[]> {
  // Settings are only read when an image needs resizing.
  const resize = pending.some((f) => isShownImageType(f.mediaType) && f.blob.size > MAX_IMAGE_BYTES) && (await window.nimis.getSettings()).resizeImages;
  return prepareUploads(pending, { api: window.nimis, resize: resize ? (f) => fitImage(f) : undefined, onProgress: onProgress && ((sent, total) => onProgress({ sent, total })) });
}

/** Progress for a composer's upload: what to show, a callback for composerUploads, and a reset for when it's done. */
export function useUploadProgress(): { progress: UploadProgress | null; onProgress: (progress: UploadProgress) => void; reset: () => void } {
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  return { progress, onProgress: setProgress, reset: () => setProgress(null) };
}

/** Whether the composer this is in holds any attachments. */
export function useHasAttachments(): boolean {
  return usePromptInputAttachments().files.length > 0;
}

/**
 * The images and files attached to the draft, above its text: images as thumbnails that open full
 * size, files by name, each with a button to take it off. Nothing when there are none.
 */
export function ComposerAttachments({ progress }: { progress?: UploadProgress | null }) {
  const attachments = usePromptInputAttachments();
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
  if (!attachments.files.length) return null;
  return (
    <PromptInputHeader className="px-3 pt-3 pb-0">
      {progress && (
        <div className="flex w-full items-center gap-2 text-xs text-muted-foreground" role="status">
          {progress.total > 0 ? (
            <>
              <Progress className="h-1 flex-1" value={(progress.sent / progress.total) * 100} aria-label="Copying attachments" />
              <span className="shrink-0 tabular-nums">
                Copying {fileSize(progress.sent)} of {fileSize(progress.total)}
              </span>
            </>
          ) : (
            <span>Preparing attachments…</span>
          )}
        </div>
      )}
      <div className="flex w-full flex-wrap items-end gap-1.5 pt-1.5">
        {attachments.files.map((file) => {
          const name = file.filename || "file";
          const remove = () => attachments.remove(file.id);
          return isShownImageType(file.mediaType) ? (
            <Thumbnail key={file.id} url={file.url} alt={name} size="small" onOpen={(url) => setOpen({ url, name })}>
              <RemoveButton name={name} onRemove={remove} />
            </Thumbnail>
          ) : (
            <AttachedFile key={file.id} name={name} onRemove={remove} preview={async () => decodePreview(new Uint8Array(await file.source.slice(0, PREVIEW_BYTES + 1).arrayBuffer()))} />
          );
        })}
      </div>
      <ImageLightbox url={open?.url ?? null} alt={open?.name ?? ""} onClose={() => setOpen(null)} />
    </PromptInputHeader>
  );
}

/**
 * Lets files be dropped anywhere on `zone` (an element around the composer, such as the whole chat)
 * to attach them, with an overlay over it while they're dragged in. `zone` must be positioned
 * (`relative`) for the overlay to cover it. While `disabled`, drops there are refused.
 */
export function ComposerDropZone({ zone, disabled }: { zone: RefObject<HTMLElement | null>; disabled?: boolean }) {
  const { add } = usePromptInputAttachments();
  const [over, setOver] = useState(false);
  const [el, setEl] = useState<HTMLElement | null>(null);
  // Read when an event comes in, so the listeners don't have to be put back each render.
  const latest = useRef({ add, disabled });
  latest.current = { add, disabled };

  useEffect(() => {
    const target = zone.current;
    setEl(target);
    if (!target) return;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      // Handled here, so the window's guard (main.tsx) doesn't refuse it.
      e.preventDefault();
      e.dataTransfer!.dropEffect = latest.current.disabled ? "none" : "copy";
      setOver(!latest.current.disabled);
    };
    const onDragLeave = (e: DragEvent) => {
      // Fired as the pointer moves between the zone's own children too: only leaving it counts.
      if (!(e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) setOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      // Captured before the composer's form sees it, which would attach the files a second time.
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      const files = e.dataTransfer?.files;
      if (!latest.current.disabled && files?.length) latest.current.add(files);
    };
    target.addEventListener("dragover", onDragOver, true);
    target.addEventListener("dragleave", onDragLeave, true);
    target.addEventListener("drop", onDrop, true);
    return () => {
      target.removeEventListener("dragover", onDragOver, true);
      target.removeEventListener("dragleave", onDragLeave, true);
      target.removeEventListener("drop", onDrop, true);
      setOver(false);
    };
  }, [zone]);

  if (!el || !over) return null;
  return createPortal(
    <div aria-hidden className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-background/70 p-3 backdrop-blur-[2px]">
      <div className="flex size-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/50 text-sm text-muted-foreground">
        <Upload className="size-6" />
        <span className="font-medium text-foreground">Drop to attach</span>
        <span>Images and files go with your next message</span>
      </div>
    </div>,
    el,
  );
}

/** Opens the file picker to attach images or files. */
export function AttachButton({ disabled }: { disabled?: boolean }) {
  const attachments = usePromptInputAttachments();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <PromptInputButton className="rounded-full text-muted-foreground" aria-label="Attach images or files" disabled={disabled} onClick={() => attachments.openFileDialog()}>
          <Paperclip />
        </PromptInputButton>
      </TooltipTrigger>
      <TooltipContent>Attach images or files (or paste or drop them in)</TooltipContent>
    </Tooltip>
  );
}

/**
 * Keeps a composer from sending twice. PromptInput reads its files before it calls onSubmit, which
 * takes a moment for big ones, with the draft still showing. From the submit until `done`, further
 * submits are dropped and `sending` is true, for the composer to disable its Send button.
 */
export function useSendGuard(): { sending: boolean; onSubmitCapture: (e: FormEvent) => void; done: () => void } {
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  return {
    sending,
    onSubmitCapture: (e) => {
      if (busy.current) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      busy.current = true;
      setSending(true);
    },
    done: () => {
      busy.current = false;
      setSending(false);
    },
  };
}
