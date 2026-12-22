import { diffLines } from "diff";
import { cn } from "@/lib/utils";

/** An unchanged part cut down to the lines next to a change. */
function shorten(text: string, first: boolean, last: boolean) {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length <= 3) return lines.join("\n  ");
  return [...(first ? [] : [lines[0]]), "…", ...(last ? [] : [lines.at(-1)])].join("\n  ");
}

export function AssistantSettingsDiff({ before, after, short }: { before: string; after: string; short?: boolean }) {
  // Bound work while typing. Large rewrites can show both complete versions.
  const changes = diffLines(before, after, { maxEditLength: 300 })
    ?? [{ removed: true, value: before }, { added: true, value: after }];
  return (
    <pre aria-label="Changes" className={cn("overflow-y-auto whitespace-pre-wrap break-words rounded-md border p-2 text-xs", short ? "max-h-96" : "max-h-52")}>
      {changes.map(({ value, added, removed }, i) => removed
        ? <del className="block bg-destructive/10" key={i}>− {value}</del>
        : added ? <ins className="block bg-emerald-500/15" key={i}>+ {value}</ins>
        : <span className="block" key={i}>  {short ? shorten(value, i === 0, i === changes.length - 1) : value}</span>)}
    </pre>
  );
}
