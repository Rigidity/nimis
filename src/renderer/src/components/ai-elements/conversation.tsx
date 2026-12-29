"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowDownIcon } from "lucide-react";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { updateScroll, type ScrollPosition } from "@/conversationScroll";

function useConversationScroll() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const position = useRef<ScrollPosition>({ top: 0, following: true });
  const [isAtBottom, setAtBottom] = useState(true);

  const sync = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    position.current = updateScroll(el, position.current);
    setAtBottom(position.current.following);
  }, []);

  const moveTo = useCallback((top: number | "bottom") => {
    position.current = { top: top === "bottom" ? 0 : top, following: top === "bottom", restore: true };
    sync();
  }, [sync]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // Streamdown can temporarily remove a code block during highlighting.
    // Keep the last measured height until layout settles so the browser cannot
    // clamp scrollTop during that replacement and mimic an upward scroll.
    // Measure the inner element so a genuine shrink still reaches the observer.
    const wrapper = content.parentElement!;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === content) wrapper.style.minHeight = `${entry.borderBoxSize[0].blockSize}px`;
      }
      sync();
    });
    // Streaming and late markdown layout change the content. The composer,
    // headlines and playback controls can resize just the viewport.
    observer.observe(content, { box: "border-box" });
    observer.observe(el);
    el.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", sync);
    };
  }, [sync]);
  return { scrollRef, contentRef, position, moveTo, isAtBottom };
}

const ConversationContext = createContext<ReturnType<typeof useConversationScroll> | null>(null);

export function useConversation() {
  const context = useContext(ConversationContext);
  if (!context) throw new Error("Missing Conversation");
  return context;
}

export function Conversation({ className, ...props }: ComponentProps<"div">) {
  const context = useConversationScroll();
  return (
    <ConversationContext.Provider value={context}>
      <div className={cn("relative flex-1 overflow-hidden", className)} role="log" {...props} />
    </ConversationContext.Provider>
  );
}

export function ConversationContent({ className, ...props }: ComponentProps<"div">) {
  const { scrollRef, contentRef, isAtBottom } = useConversation();
  return (
    // While following, native anchoring can move scrollTop up on reflow,
    // indistinguishable from a reader scrolling away from the end.
    <div
      ref={scrollRef}
      className={cn("size-full overflow-y-auto [scrollbar-gutter:stable_both-edges] pointer-coarse:overscroll-none", isAtBottom && "[overflow-anchor:none]")}
    >
      <div>
        <div ref={contentRef} className={cn("flex flex-col gap-8 p-4", className)} {...props} />
      </div>
    </div>
  );
}

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  onClick,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, moveTo } = useConversation();

  return (
    (!isAtBottom || onClick) && (
      <Button
        className={cn(
          // nimis: solid in Dark too, since the conversation shows through the outline variant's fill.
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full dark:bg-card dark:hover:bg-accent",
          className
        )}
        aria-label="Jump to bottom"
        onClick={event => { onClick?.(event); moveTo("bottom"); }}
        size="icon"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};
