import { Paperclip } from "lucide-react";
import type { FileUIPart } from "ai";
import { toast } from "sonner";
import { type FormEvent, useRef, useState } from "react";
import { ATTACHMENT_LIMIT_TEXT, type AttachmentUpload, isShownImageType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "@shared/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton, PromptInputHeader, type PromptInputProps, usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { uploadFromDataUrl } from "./attachmentFiles";
import { AttachedFile, RemoveButton } from "./Attachments";
import { ImageLightbox, Thumbnail } from "./ToolImages";

/** What a composer's PromptInput takes for attachments: their limits, and how it reports going past them. */
export const COMPOSER_ATTACHMENT_PROPS = {
  multiple: true,
  maxFiles: MAX_ATTACHMENTS,
  maxFileSize: MAX_ATTACHMENT_BYTES,
  onError: (err) => toast.error(err.code === "max_file_size" ? ATTACHMENT_LIMIT_TEXT.size : err.code === "max_files" ? ATTACHMENT_LIMIT_TEXT.count : err.message),
} satisfies Partial<PromptInputProps>;

/** The composer's files, read as data: URLs when it submits, as uploads for `window.nimis`. */
export function composerUploads(files: FileUIPart[]): AttachmentUpload[] {
  return files.map((f) => uploadFromDataUrl(f.url, f.filename, f.mediaType));
}

/** Whether the composer this is in holds any attachments. */
export function useHasAttachments(): boolean {
  return usePromptInputAttachments().files.length > 0;
}

/**
 * The images and files attached to the draft, above its text: images as thumbnails that open full
 * size, files by name, each with a button to take it off. Nothing when there are none.
 */
export function ComposerAttachments() {
  const attachments = usePromptInputAttachments();
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
  if (!attachments.files.length) return null;
  return (
    <PromptInputHeader className="px-3 pt-3 pb-0">
      <div className="flex w-full flex-wrap items-end gap-1.5 pt-1.5">
        {attachments.files.map((file) => {
          const name = file.filename || "file";
          const remove = () => attachments.remove(file.id);
          return isShownImageType(file.mediaType) ? (
            <Thumbnail key={file.id} url={file.url} alt={name} size="small" onOpen={(url) => setOpen({ url, name })}>
              <RemoveButton name={name} onRemove={remove} />
            </Thumbnail>
          ) : (
            <AttachedFile key={file.id} name={name} path={null} onRemove={remove} />
          );
        })}
      </div>
      <ImageLightbox url={open?.url ?? null} alt={open?.name ?? ""} onClose={() => setOpen(null)} />
    </PromptInputHeader>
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
