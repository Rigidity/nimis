import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** A search box over a list of tasks, with what it says when there are none and a line about the list below. */
export function TaskList<T>({ search, rows, empty, footer, children }: {
  search: { value: string; onChange: (value: string) => void; label: string; placeholder: string; maxLength?: number };
  rows: T[] | undefined;
  empty: string;
  footer: ReactNode;
  children: (row: T) => ReactNode;
}) {
  const { onChange, label, ...input } = search;
  return <>
    <Input type="search" aria-label={label} {...input} onChange={e => onChange(e.target.value)} />
    {!rows ? <p role="status">Loading…</p> : <>
      <Card className="gap-0 divide-y overflow-hidden py-0">
        {!rows.length && <p className="p-4 text-muted-foreground">{empty}</p>}
        {rows.map(children)}
      </Card>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">{footer}</div>
    </>}
  </>;
}
