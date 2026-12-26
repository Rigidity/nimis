// The dashboard's building blocks: a part with its heading and count, cards of rows, and folds.

import { ChevronRight } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ItemGroup } from "./model";
import { keepPlace, useKept } from "./keep";

/** One part of the page. Shown only when it has something. `action` goes at the end of its heading. */
export function Section({ title, count, action, children }: { title: string; count: number; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-3">
        {/* Focused when the row that had the focus goes, so a keyboard keeps its place (see useFocusKept). */}
        <h2 id={id} tabIndex={-1} className="min-w-0 flex-1 text-sm font-semibold">
          {title} <span className="ml-1 font-normal text-muted-foreground tabular-nums">{count}</span>
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Rows in one box, with a line between them. */
export function Card({ children }: { children: ReactNode }) {
  return <div className="divide-y overflow-hidden rounded-lg border bg-card text-card-foreground">{children}</div>;
}

/**
 * One item: an icon, what it is, a line about it, and what can be done with it. With `onToggle`, its text
 * is a button that shows or hides `children` under it, without moving the row (see keepPlace). `toggleLabel` adds
 * a visible button for that too, only for a pointer: the text already is one to a keyboard or screen reader.
 */
export function Row({ icon, title, detail, note, actions, open, onToggle, toggleLabel, children }: {
  icon: ReactNode;
  title: ReactNode;
  detail: ReactNode;
  /** A second line, such as the command a thread wants to run. */
  note?: ReactNode;
  actions?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  toggleLabel?: string;
  children?: ReactNode;
}) {
  const panel = useId();
  const row = useRef<HTMLDivElement>(null);
  const toggle = onToggle && (() => keepPlace(row.current, onToggle));
  const text = (
    <>
      <span className="text-sm font-medium wrap-anywhere">{title}</span>
      <span className="text-xs text-muted-foreground wrap-anywhere">{detail}</span>
      {note && <span className="line-clamp-2 text-xs text-muted-foreground wrap-anywhere">{note}</span>}
    </>
  );
  return (
    <div ref={row}>
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <span aria-hidden className="shrink-0 [&_svg]:size-4">{icon}</span>
        {toggle ? (
          <button type="button" aria-expanded={!!open} aria-controls={open ? panel : undefined} onClick={toggle}
            className="flex min-h-9 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-sm text-left">
            {text}
            {toggleLabel && <span className="sr-only">{toggleLabel}</span>}
          </button>
        ) : <div className="flex min-h-9 min-w-0 flex-1 flex-col justify-center gap-0.5">{text}</div>}
        {(actions || toggleLabel) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {actions}
            {toggleLabel && <Button size="sm" variant="outline" aria-hidden tabIndex={-1} onClick={toggle}>{toggleLabel}</Button>}
          </div>
        )}
      </div>
      {open && <div id={panel}>{children}</div>}
    </div>
  );
}

/** A line that opens to show more. Whether it's open is kept by `id` while the page is away; `startOpen` opens one never touched, and one it becomes true for. */
export function Fold({ id, title, count, summary, heading = "h3", startOpen = false, children }: {
  id: string;
  title: string;
  count: number;
  summary?: string;
  heading?: "h2" | "h3";
  startOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useKept(`fold:${id}`, startOpen);
  const before = useRef(startOpen);
  useLayoutEffect(() => {
    if (startOpen && !before.current) setOpen(true);
    before.current = startOpen;
  });
  const panel = useId();
  const Heading = heading;
  return (
    <div>
      <Heading>
        <button type="button" aria-expanded={open} aria-controls={open ? panel : undefined} onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 text-left hover:bg-accent">
          <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-90")} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium wrap-anywhere">{title} <span className="font-normal text-muted-foreground tabular-nums">{count}</span></span>
            {summary && !open && <span className="text-xs font-normal text-muted-foreground wrap-anywhere">{summary}</span>}
          </span>
        </button>
      </Heading>
      {open && <div id={panel} className="divide-y border-t">{children}</div>}
    </div>
  );
}

/** A long part's items by project, each project a fold. `id` tells this part's folds from another's. */
export function Groups<T extends { id: string }>({ id, groups, open, more, summary, children }: {
  id: string;
  groups: readonly ItemGroup<T>[];
  /** The item that's open. Its group opens as it becomes that, and starts open if it's formed around it. */
  open?: string | null;
  /** These follow items already listed above, so their counts say "more". */
  more?: boolean;
  summary?: (items: readonly T[]) => string;
  children: (item: T) => ReactNode;
}) {
  if (!groups.length) return null;
  return (
    <Card>
      {groups.map((group) => (
        <Fold key={group.key} id={`${id}/${group.key}`} title={more ? `More in ${group.label}` : group.label} count={group.items.length} startOpen={group.items.some((i) => i.id === open)} summary={summary?.(group.items)}>
          {group.items.map(children)}
        </Fold>
      ))}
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
