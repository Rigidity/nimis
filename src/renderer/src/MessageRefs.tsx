// Quoting messages: the chip a reference shows as, the quote a reply starts with, and the Reply button
// and right-click menu on each message. messageQuotes.ts and @shared/messageRefs hold the logic.

import { Copy, Ellipsis, Link2, MessageSquareQuote, Reply, TextSelect } from "lucide-react";
import { type ComponentProps, type MouseEvent, type ReactNode, type SyntheticEvent, useContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { type MessageRef, messageRefs, referenceText, textWithRefs, USER_AUTHOR } from "@shared/messageRefs";
import { Message } from "@/components/ai-elements/message";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { RemoveButton } from "./Attachments";
import { copyText } from "./copyText";
import { showError } from "./errors";
import { selectedWithin } from "./messageQuotes";
import { findThread, ThreadNavContext } from "./ThreadRefs";

const UNAVAILABLE = "This message was deleted, or can't be opened from this computer";
const writer = (ref: MessageRef) => (ref.author === USER_AUTHOR ? "You" : ref.author.charAt(0).toUpperCase() + ref.author.slice(1));
const tooltip = (ref: MessageRef, title: string, problem?: string) => [problem, `${writer(ref)} in "${title}", ${ref.sent}`, ref.text].filter(Boolean).join("\n");

type Nav = Parameters<typeof findThread>[0];

/** Where a quoted message is now: its thread's current title, and how to open it there. `problem` says why it can't be. */
function sourceOf(nav: Nav, ref: MessageRef): { title: string; open?: () => void; problem?: string } {
  const { seq } = ref;
  if (seq === null) return { title: ref.title };
  const found = findThread(nav, ref.threadId);
  if (!found) return { title: ref.title, problem: UNAVAILABLE };
  if ("known" in found) return { title: found.known.title, problem: `On ${found.where}, which is offline` };
  return { title: found.thread.title, open: () => found.open(ref.threadId, seq) };
}
const useSource = (ref: MessageRef) => sourceOf(useContext(ThreadNavContext), ref);

/**
 * A reference in a message: the thread's name and the start of what was said, opening the thread there.
 * Like ReplyQuote it isn't selectable, so quoting a selection around it doesn't quote it as the message's own words.
 */
function MessageChip({ quoted }: { quoted: MessageRef }) {
  const { title, open, problem } = useSource(quoted);
  const className = "mx-px select-none inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 px-1.5 align-[-0.2em] text-[0.9em] leading-snug font-medium whitespace-nowrap";
  const body = (
    <>
      <MessageSquareQuote className="size-3.25 shrink-0 text-muted-foreground" />
      <span className="max-w-48 truncate">{title}</span>
      <span className="max-w-56 min-w-0 shrink-3 truncate font-normal text-muted-foreground">{quoted.text}</span>
      {problem && <span className="shrink-0 font-normal text-muted-foreground italic">unavailable</span>}
    </>
  );
  return open ? (
    <button type="button" className={cn(className, "cursor-pointer text-foreground hover:bg-accent")} title={tooltip(quoted, title)} onClick={open}>
      {body}
    </button>
  ) : (
    <span className={cn(className, "border-dashed")} title={tooltip(quoted, title, problem)}>
      {body}
    </span>
  );
}

/** Text with the references in it as chips, and what's between them as `render` shows it. */
export function TextWithRefs({ text, render = (part) => part }: { text: string; render?: (text: string) => ReactNode }) {
  return textWithRefs(text).map((part, i) => (typeof part === "string" ? <span key={i}>{render(part)}</span> : <MessageChip key={i} quoted={part} />));
}

/** The message a reply answers, which opens it. In a composer it can be taken off. */
export function ReplyQuote({ reply, onRemove, className }: { reply: MessageRef; onRemove?: () => void; className?: string }) {
  const { title, open, problem } = useSource(reply);
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1 font-medium">
        <Reply className="size-3 shrink-0" />
        <span className="truncate">{writer(reply)}</span>
        {problem && <span className="shrink-0 font-normal italic">· unavailable</span>}
      </span>
      <span className="line-clamp-2 wrap-anywhere whitespace-pre-line">{reply.text.replace(/\n\s*\n/g, "\n")}</span>
    </>
  );
  const box = "flex min-w-0 flex-1 flex-col gap-0.5 border-l-2 pl-2 text-left text-xs text-muted-foreground";
  return (
    <div className={cn("flex w-full min-w-0 items-start gap-2 whitespace-normal select-none", className)}>
      {open ? (
        <button type="button" className={cn(box, "cursor-pointer border-info/60 hover:text-foreground")} title={tooltip(reply, title)} aria-label={`Replying to ${writer(reply)}. Show the message`} onClick={open}>
          {body}
        </button>
      ) : (
        <div className={cn(box, "border-dashed")} title={tooltip(reply, title, problem)}>{body}</div>
      )}
      {onRemove && <span className="relative size-5 shrink-0"><RemoveButton name="quote" onRemove={onRemove} /></span>}
    </div>
  );
}

/** Whether a message quotes one that's gone or can't be opened from here. */
export const quotesMissing = (text: string, nav: Nav) => messageRefs(text).some((ref) => ref.seq !== null && !sourceOf(nav, ref).open);

/**
 * Asks before sending a message that quotes one that's gone, since the agent can't read around it.
 * `check` resolves to whether to send; `dialog` goes outside the composer's form (see Composer).
 */
export function useQuoteCheck(): { check: (text: string) => Promise<boolean>; dialog: ReactNode } {
  const nav = useContext(ThreadNavContext);
  const [asking, setAsking] = useState<((send: boolean) => void) | null>(null);
  // Leaving the page is not a yes. Once answered, this does nothing.
  useEffect(() => () => asking?.(false), [asking]);
  const answer = (send: boolean) => {
    asking?.(send);
    setAsking(null);
  };
  return {
    check: (text) =>
      !quotesMissing(text, nav) ? Promise.resolve(true) : new Promise((resolve) => setAsking(() => resolve)),
    dialog: (
      <AlertDialog open={asking !== null} onOpenChange={(open) => !open && answer(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send without the original message?</AlertDialogTitle>
            <AlertDialogDescription>A message you're quoting was deleted, or can't be opened from this computer. The agent gets the quoted text but can't read the rest.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => answer(true)}>Send anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  };
}

/**
 * Whether a right-click or long press keeps what it does elsewhere: on links and images, and in what's
 * opened from the message, such as a file's preview, whose events React passes up to it.
 */
const keepsNativeMenu = (e: SyntheticEvent) => !e.currentTarget.contains(e.target as Node) || !!(e.target as Element).closest("a[href], img");

/**
 * A message that can be quoted: right-clicking it (or a long press, or `actions`' More button) offers
 * Reply and Copy reference, for what's selected in it or else all of it. `quote` makes the reference;
 * without `onReply` there's no composer to reply in. `children` gets the buttons to show with it, and marks
 * what the message says, which is what a selection has to be in, with `data-quotable`.
 */
export function QuotableMessage({ quote, onReply, children, ...props }: Omit<ComponentProps<typeof Message>, "children"> & {
  quote: (selected: string | null) => MessageRef | null;
  onReply?: (ref: MessageRef) => void;
  children: (actions: ReactNode) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const selection = () => selectedWithin(root.current?.querySelector("[data-quotable]"));
  /** What was selected as the pointer went down, before the browser changed it; undefined when the keyboard was used since. */
  const pressed = useRef<string | null | undefined>(undefined);
  const byButton = useRef(false);
  /** What was selected before the press, if that's what the click or menu came from. */
  const before = () => (pressed.current === undefined ? selection() : pressed.current);
  /** What the open menu is about, if not the whole message. */
  const [selected, setSelected] = useState<string | null>(null);
  const afterClose = useRef<(() => void) | null>(null);

  const reply = (part: string | null) => {
    const ref = quote(part);
    if (ref) onReply?.(ref);
  };
  const copy = (text: string, done: string) =>
    void copyText(text).then(() => toast.success(done), showError);
  const onOpenChange = (open: boolean) => {
    if (!open) return;
    const now = selection();
    const was = before();
    // Browsers select the word under a right-click or long press, which isn't a part the user chose.
    // Pressing the button instead can drop the selection.
    const chosen = byButton.current || was === now ? was : null;
    if (!chosen && now) window.getSelection()?.removeAllRanges();
    byButton.current = false;
    setSelected(chosen);
  };
  const openMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    byButton.current = true;
    e.currentTarget.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom }));
  };
  // Keeps what's selected showing while a button acts on it.
  const keepSelection = (e: MouseEvent) => e.preventDefault();
  const quiet = "text-muted-foreground opacity-0 transition-opacity group-focus-within/quotable:opacity-100 group-hover/quotable:opacity-100 group-data-[state=open]/quotable:opacity-100 pointer-coarse:opacity-100";
  const actions = (
    <span className="-my-1 inline-flex items-center">
      {onReply && (
        <Button variant="ghost" size="xs" className={quiet} title="Reply to this message, or to the part of it that's selected" onMouseDown={keepSelection}
          onClick={() => reply(before())}>
          <Reply /> Reply
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" className={quiet} aria-label="Message actions" aria-haspopup="menu" title="Message actions" onMouseDown={keepSelection} onClick={openMenu}>
        <Ellipsis />
      </Button>
    </span>
  );
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>
        <Message
          {...props}
          // Message hands it to its div, though its type doesn't list it.
          {...{ ref: root }}
          // The trigger turns off iOS's own long-press menu, which links and images keep.
          className={cn("group/quotable [&_:is(a[href],img)]:[-webkit-touch-callout:default]", props.className)}
          onPointerDownCapture={() => (pressed.current = selection())}
          onKeyDownCapture={() => (pressed.current = undefined)}
          onContextMenuCapture={(e) => keepsNativeMenu(e) && e.stopPropagation()}
          // The same for a long press.
          onPointerDown={(e) => e.pointerType !== "mouse" && keepsNativeMenu(e) && e.preventDefault()}
        >
          {children(actions)}
        </Message>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-52"
        onCloseAutoFocus={(e) => {
          const action = afterClose.current;
          afterClose.current = null;
          if (!action) return;
          e.preventDefault();
          action();
        }}
      >
        {selected && (
          <>
            <ContextMenuItem onSelect={() => copy(window.getSelection()?.toString() || selected, "Copied")}><Copy /> Copy</ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {onReply && <ContextMenuItem onSelect={() => (afterClose.current = () => reply(selected))}><Reply /> {selected ? "Reply to selection" : "Reply"}</ContextMenuItem>}
        <ContextMenuItem
          onSelect={() => {
            const ref = quote(selected);
            if (ref) copy(referenceText(ref), "Copied a reference to the message");
          }}
        >
          <Link2 /> Copy reference
        </ContextMenuItem>
        {!selected && (
          // A long press opens this menu, so it's also how to start selecting a part.
          <ContextMenuItem
            className="hidden pointer-coarse:flex"
            onSelect={() => {
              const text = root.current?.querySelector("[data-quotable]");
              if (text) afterClose.current = () => window.getSelection()?.selectAllChildren(text);
            }}
          >
            <TextSelect /> Select text
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
