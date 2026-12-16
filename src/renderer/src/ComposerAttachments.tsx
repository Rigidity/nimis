import { decodePreview, PREVIEW_BYTES } from "@shared/textPreview";
import { Paperclip, Upload } from "lucide-react";
import type { FileUIPart } from "ai";
import { toast } from "sonner";
import { type FormEvent, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ATTACHMENT_LIMIT_TEXT, type AttachmentUpload, isShownImageType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton, PromptInputHeader, type PromptInputMessage, type PromptInputProps, usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { cancelStaged, fileSize, type PendingFile, pendingUploads, type SendState, sendsInFlight, sendWithUploads, type UploadProgress } from "./attachmentFiles";
import { AttachedFile, RemoveButton } from "./Attachments";
import { ImageLightbox, Thumbnail } from "./ToolImages";

/** What a composer's PromptInput takes for attachments: their limits, and how it reports going past them. */
export const COMPOSER_ATTACHMENT_PROPS = {
  multiple: true,
  maxFiles: MAX_ATTACHMENTS,
  maxFileSize: MAX_ATTACHMENT_BYTES,
  onError: (err) => toast.error(err.code === "max_file_size" ? ATTACHMENT_LIMIT_TEXT.size : err.code === "max_files" ? ATTACHMENT_LIMIT_TEXT.count : err.message),
} satisfies Partial<PromptInputProps>;

/**
 * Sends a message with the composer's files as uploads for `window.nimis`: big
 * files copied in pieces, reporting how far it's got, and images too big to send as images scaled
 * down unless Settings.resizeImages is off. If sending fails, the copied files are deleted.
 */
export function sendWithComposerFiles<T>(
  files: PromptInputMessage["files"],
  { onProgress, signal, commit }: { onProgress: (progress: UploadProgress) => void; signal?: AbortSignal; commit?: () => boolean },
  send: (uploads: AttachmentUpload[]) => Promise<T>,
): Promise<T> {
  return sendWithUploads(
    window.nimis,
    async () => {
      // Nothing copied yet: reading files and resizing images can take a moment.
      if (files.length) onProgress({ sent: 0, total: 0 });
      // The file itself, read a piece at a time rather than whole.
      const pending = files.map((f): PendingFile => ({ blob: f.source, name: f.filename || "file", mediaType: f.mediaType || "" }));
      const uploads = await pendingUploads(pending, { api: window.nimis, onProgress, signal });
      // Past here it can't be cancelled. prepareUploads checked last, so commit refuses only as a backstop.
      if (commit && !commit()) {
        cancelStaged(window.nimis, uploads);
        throw signal?.reason ?? new DOMException("Cancelled.", "AbortError");
      }
      return uploads;
    },
    send,
  );
}

/** Whether the component is still on screen, for work that outlives it. */
export function useOpenRef(): RefObject<boolean> {
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return open;
}

/** How many pages are open for each draft key (see useOpenPage). */
const openPages = new Map<string, number>();

/** Counts this page as open for `key` while it's on screen, so work it started can tell if one still is (pageOpen). */
export function useOpenPage(key: string): void {
  useEffect(() => {
    openPages.set(key, (openPages.get(key) ?? 0) + 1);
    return () => {
      const left = (openPages.get(key) ?? 1) - 1;
      if (left) openPages.set(key, left);
      else openPages.delete(key);
    };
  }, [key]);
}

/** Whether a page for draft `key` is open, the one that started something or one opened again since. */
export function pageOpen(key: string): boolean {
  return openPages.has(key);
}

/** Whether the composer this is in holds any attachments. */
export function useHasAttachments(): boolean {
  return usePromptInputAttachments().files.length > 0;
}

/** How far sending attachments has got: a bar with "Copying X of Y" while big files copy, and a way to cancel if given one. */
export function UploadProgressLine({ progress, onCancel, cancelling }: { progress: UploadProgress; onCancel?: () => void; cancelling?: boolean }) {
  return (
    <div className="flex w-full items-center gap-2 text-xs text-muted-foreground" role="status">
      {progress.total > 0 ? (
        <>
          <Progress className="h-1 flex-1" value={(progress.sent / progress.total) * 100} aria-label="Copying attachments" />
          <span className="shrink-0 tabular-nums">
            Copying {fileSize(progress.sent)} of {fileSize(progress.total)}
          </span>
        </>
      ) : (
        <span className="flex-1">Sending attachments…</span>
      )}
      {cancelling ? (
        <span className="shrink-0">Cancelling…</span>
      ) : (
        onCancel && (
          <Button type="button" size="xs" variant="ghost" className="h-5 shrink-0 px-1.5 text-xs" onClick={onCancel}>
            Cancel sending
          </Button>
        )
      )}
    </div>
  );
}

/**
 * The images and files attached to the draft, above its text: images as thumbnails that open full
 * size, files by name, each with a button to take it off. Nothing when there are none. While they're
 * being sent, how that's going (see useComposerSend), with Cancel sending only while it can still stop it.
 */
export function ComposerAttachments({ progress, cancelState, onCancel }: { progress?: UploadProgress | null; cancelState?: SendState["cancel"] | null; onCancel?: () => void }) {
  const attachments = usePromptInputAttachments();
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
  // Progress without files: a send from before the composer was opened again is still copying.
  if (!attachments.files.length && !progress) return null;
  return (
    <PromptInputHeader className="px-3 pt-3 pb-0">
      {progress && <UploadProgressLine progress={progress} onCancel={cancelState === "available" ? onCancel : undefined} cancelling={cancelState === "requested"} />}
      <div className="flex w-full flex-wrap items-end gap-1.5 pt-1.5">
        {attachments.files.map((file) => {
          const name = file.filename || "file";
          // Not while they're being sent: what's being copied can't be taken back.
          const remove = progress ? undefined : () => attachments.remove(file.id);
          return isShownImageType(file.mediaType) ? (
            <Thumbnail key={file.id} url={file.url} alt={name} size="small" onOpen={(url) => setOpen({ url, name })}>
              {remove && <RemoveButton name={name} onRemove={remove} />}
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
 * A composer's send (`key` is its draft key), from the submit until it's done: whether one is in
 * flight, how far copying its files has got, and a submit handler that holds a second send back
 * meanwhile. It outlives the composer, so opening the thread again mid-copy still shows it.
 */
export function useComposerSend(key: string): {
  sending: boolean;
  progress: UploadProgress | null;
  /** Whether it can still be cancelled (see SendState). */
  cancelState: SendState["cancel"] | null;
  onSubmitCapture: (e: FormEvent) => void;
  onProgress: (progress: UploadProgress) => void;
  /** The send's own signal, aborted by cancel; read it once the submit has started. */
  signal: () => AbortSignal | undefined;
  cancel: () => void;
  /** Marks it as handed to the backend; false if it was cancelled first. */
  commit: () => boolean;
  done: () => void;
} {
  const state = useSyncExternalStore(sendsInFlight.subscribe, () => sendsInFlight.get(key));
  return {
    sending: state !== undefined,
    progress: state?.progress ?? null,
    cancelState: state?.cancel ?? null,
    onSubmitCapture: (e) => {
      if (sendsInFlight.start(key)) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onProgress: (progress) => sendsInFlight.progress(key, progress),
    signal: () => sendsInFlight.signal(key),
    cancel: () => sendsInFlight.cancel(key),
    commit: () => sendsInFlight.commit(key),
    done: () => sendsInFlight.finish(key),
  };
}
