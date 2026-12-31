// The dashboard's building blocks: a part with its heading and count, cards of rows, and folds.

import { ArrowRight, ChevronRight, ExternalLink } from "lucide-react";
import { Fragment, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { externalLinkProps } from "@/externalLink";
import { keepPlace, useKept } from "./keep";

/** One part of the page. Shown only when it has something. */
export function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5">
      {/* Focused when the row that had the focus goes, so a keyboard keeps its place (see useFocusKept). */}
      <h2 id={id} tabIndex={-1} className="text-sm font-semibold wrap-anywhere">
        {title} <span className="ml-1 font-normal text-muted-foreground tabular-nums">{count}</span>
      </h2>
      {children}
    </section>
  );
}

/** Points down while what it's for is open. */
const Chevron = ({ open, className }: { open?: boolean; className?: string }) =>
  <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-90", className)} />;

const Icon = ({ children }: { children: ReactNode }) => <span aria-hidden className="shrink-0 [&_svg]:size-4">{children}</span>;

// Only stack the actions if there is no room for a readable title.
const actionLine = "flex-wrap justify-end @max-[16rem]/ready:pb-2 @max-[16rem]/ready:[&>:first-child]:basis-full";

const OpenThread = ({ title, onOpen }: { title: ReactNode; onOpen: () => void }) => (
  <Button size="sm" variant="ghost" className="mr-2 shrink-0 text-muted-foreground @max-md/ready:hidden" aria-label={typeof title === "string" ? `Open thread: ${title}` : "Open thread"} onClick={onOpen}>Open</Button>
);

/** What's in the way, or gets there soon. Only the words that say so, never a whole line, look the same wherever they are. */
export const Problem = ({ children }: { children: ReactNode }) => <span className="text-warning">{children}</span>;

/** A line's parts with dots between them, less those there's nothing to say about. */
export const dotted = (...parts: ReactNode[]): ReactNode => parts.filter(Boolean).map((part, i) => <Fragment key={i}>{i > 0 && " · "}{part}</Fragment>);

/** What's in an open row or fold. The line runs down from its chevron, so it's clear where it ends, or beside that on a phone. */
const Opened = ({ id, threadTitle, onOpen, children }: { id: string; threadTitle?: string; onOpen?: () => void; children: ReactNode }) => (
  <div id={id} className="border-t">
    <div className="ml-2 divide-y border-l md:ml-5.5">
      {threadTitle !== undefined && onOpen && (
        <button type="button" className="hidden min-h-11 w-full items-center gap-2 px-3.5 text-left text-sm hover:bg-accent @max-md/ready:flex" onClick={onOpen}>
          <span className="shrink-0 font-medium">Open thread</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{threadTitle}</span>
          <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      )}
      {children}
    </div>
  </div>
);

/** Rows in one box, with a line between them. */
export function Card({ children }: { children: ReactNode }) {
  return <div className="divide-y overflow-hidden rounded-lg border bg-card text-card-foreground">{children}</div>;
}

/**
 * One item: an icon, what it is, a line about it, and Open for its thread (`onOpen`), which is all that's gone when
 * there's none, after a link to `web` where it has a page of its own. With `onToggle`, its text is a button that shows or hides `children` under it, without moving the row
 * (see keepPlace), with a chevron like a fold's. What else can be done with it goes in `children`.
 */
export function Row({ icon, title, detail, note, open, onToggle, onOpen, web, action, threadTitle, children }: {
  icon: ReactNode;
  title: ReactNode;
  detail: ReactNode;
  /** A second line, such as the command a thread wants to run. */
  note?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  action?: ReactNode;
  /** On narrow reviews Open moves into the expanded card with the thread name. */
  threadTitle?: string;
  web?: { url: string; label: string };
  children?: ReactNode;
}) {
  const panel = useId();
  const row = useRef<HTMLDivElement>(null);
  const toggle = onToggle && (() => keepPlace(row.current, onToggle));
  const text = (
    <>
      <Chevron open={open} className={toggle ? undefined : "invisible"} />
      <Icon>{icon}</Icon>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium wrap-anywhere">{title}</span>
        <span className="text-xs text-muted-foreground wrap-anywhere">{detail}</span>
        {note && <span className={cn("text-xs text-muted-foreground wrap-anywhere", !open && "line-clamp-2")}>{note}</span>}
      </span>
    </>
  );
  const line = "flex min-h-14 min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5 @max-md/ready:gap-1.5 @max-md/ready:pl-2 @max-md/ready:pr-1";
  return (
    <div ref={row} className={threadTitle !== undefined ? "@container/ready" : undefined}>
      <div className={cn("flex items-center has-[>:first-child:is(button):hover]:bg-accent", action && actionLine)}>
        {toggle ? <button type="button" aria-expanded={!!open} aria-controls={open ? panel : undefined} onClick={toggle} className={cn(line, "text-left")}>{text}</button>
          : <div className={line}>{text}</div>}
        {web && <Button asChild size="icon-sm" variant="ghost" className="shrink-0 text-muted-foreground @max-md/ready:size-10"><a href={web.url} {...externalLinkProps(web.url)} rel="noreferrer" aria-label={web.label} title={web.label}><ExternalLink /></a></Button>}
        {action}
        {onOpen && <OpenThread title={title} onOpen={onOpen} />}
      </div>
      {open && <Opened id={panel} threadTitle={threadTitle} onOpen={onOpen}>{children}</Opened>}
    </div>
  );
}

/** Whether something is open, kept by `id` while the page is away. `startOpen` opens one never touched, and one it becomes true for. */
function useKeptOpen(id: string, startOpen: boolean) {
  const [open, setOpen] = useKept(`fold:${id}`, startOpen);
  const before = useRef(startOpen);
  useLayoutEffect(() => {
    if (startOpen && !before.current) setOpen(true);
    before.current = startOpen;
  });
  return [open, setOpen] as const;
}

/** A line that opens to show more. Whether it's open is kept by `id` while the page is away. With `onToggle`, whoever shows it keeps that instead, as `open`. With `onOpen`, it stands for an item, with a header like a row's. */
export function Fold({ id, icon, title, count, summary, heading = "h3", open: shown = false, onToggle, onOpen, action, threadTitle, children }: {
  id: string;
  icon: ReactNode;
  title: string;
  count: number | string;
  summary?: ReactNode;
  heading?: "h2" | "h3";
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  action?: ReactNode;
  /** On narrow reviews Open moves into the expanded card with the thread name. */
  threadTitle?: string;
  children: ReactNode;
}) {
  const [kept, setOpen] = useKept(`fold:${id}`, false);
  const open = onToggle ? shown : kept;
  const panel = useId();
  const fold = useRef<HTMLDivElement>(null);
  const Heading = heading;
  return (
    <div ref={fold} className={threadTitle !== undefined ? "@container/ready" : undefined}>
      <div className={cn("flex items-center has-[>:first-child:hover]:bg-accent", action && actionLine)}>
      <Heading className="min-w-0 flex-1">
        <button type="button" aria-expanded={open} aria-controls={open ? panel : undefined} onClick={() => onToggle ? keepPlace(fold.current, onToggle) : setOpen(!open)}
          className="flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 @max-md/ready:gap-1.5 @max-md/ready:pl-2 @max-md/ready:pr-1 text-left">
          <Chevron open={open} />
          <Icon>{icon}</Icon>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium wrap-anywhere">{title} <span className="font-normal text-muted-foreground tabular-nums">{count}</span></span>
            {summary && (!open || onOpen) && <span className="text-xs font-normal text-muted-foreground wrap-anywhere">{summary}</span>}
          </span>
        </button>
      </Heading>
      {action}
      {onOpen && <OpenThread title={title} onOpen={onOpen} />}
      </div>
      {open && <Opened id={panel} threadTitle={threadTitle} onOpen={onOpen}>{children}</Opened>}
    </div>
  );
}

/** A part's items in one box, from `shorten`, the rest shown and hidden by a button at the end. `id` tells whether they are from another part's. */
export function Items<T extends { id: string }>({ id, listed, rest, restCount = rest.length, open, children }: {
  id: string;
  listed: readonly T[];
  rest: readonly T[];
  /** When each entry can represent several options. */
  restCount?: number;
  /** The item that's open. The rest show once it's among them. */
  open?: string | null;
  children: (item: T) => ReactNode;
}) {
  const [all, setAll] = useKeptOpen(`${id}/rest`, rest.some((i) => i.id === open));
  const button = useRef<HTMLButtonElement>(null);
  return (
    <Card>
      {listed.map(children)}
      {all && rest.map(children)}
      {rest.length > 0 && (
        // Showing less keeps the button in place, rather than what's further down the page.
        <button ref={button} type="button" aria-expanded={all} onClick={() => (all ? keepPlace(button.current, () => setAll(false)) : setAll(true))}
          className="flex min-h-11 w-full items-center justify-center gap-2 px-3.5 py-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
          {all ? "Show less" : `Show ${restCount} more`}
        </button>
      )}
    </Card>
  );
}

/** Answering a question opens the next in its place, where a double click or tap's second would answer or dismiss it unread. So nothing here can be clicked at first. */
export function JustOpened({ children }: { children: ReactNode }) {
  const [opened] = useState(() => performance.now());
  return (
    <div onClickCapture={(e) => {
      if (performance.now() - opened > 500) return;
      e.preventDefault();
      e.stopPropagation();
    }}>
      {children}
    </div>
  );
}
