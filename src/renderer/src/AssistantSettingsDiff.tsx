import { diffLines } from "diff";

export function AssistantSettingsDiff({ before, after }: { before: string; after: string }) {
  // Bound work while typing. Large rewrites can show both complete versions.
  const changes = diffLines(before, after, { maxEditLength: 300 })
    ?? [{ removed: true, value: before }, { added: true, value: after }];
  return (
    <pre aria-label="Changes" className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-md border p-2 text-xs">
      {changes.map(({ value, added, removed }, i) => removed
        ? <del className="block bg-destructive/10" key={i}>− {value}</del>
        : added ? <ins className="block bg-emerald-500/15" key={i}>+ {value}</ins>
        : <span className="block" key={i}>  {value}</span>)}
    </pre>
  );
}
