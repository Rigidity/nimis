import { diffLines } from "diff";

/** The lines around each change, without the rest of a long unchanged part. */
function shorten(text: string) {
  const lines = text.split("\n");
  return lines.length > 6 ? [...lines.slice(0, 2), "…", ...lines.slice(-3)].join("\n") : text;
}

export function AssistantSettingsDiff({ before, after, short }: { before: string; after: string; short?: boolean }) {
  // Bound work while typing. Large rewrites can show both complete versions.
  const changes = diffLines(before, after, { maxEditLength: 300 })
    ?? [{ removed: true, value: before }, { added: true, value: after }];
  return (
    <pre aria-label="Changes" className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-md border p-2 text-xs">
      {changes.map(({ value, added, removed }, i) => removed
        ? <del className="block bg-destructive/10" key={i}>− {value}</del>
        : added ? <ins className="block bg-emerald-500/15" key={i}>+ {value}</ins>
        : <span className="block" key={i}>  {short ? shorten(value) : value}</span>)}
    </pre>
  );
}
