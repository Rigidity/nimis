import { useNearby } from "./useNearby";
import { Fragment, memo, useMemo, useCallback, useEffect, useRef, useState } from "react";
import { codeToTokens, type ThemedToken } from "shiki";
import type { CodeColors } from "./codeColors";
import { codeLanguage as language } from "./codeLanguage";
import { cn } from "@/lib/utils";
import { contextRanges, type Model, type ModelInput, type Row, wordRanges } from "./reviewModel";
import { diffQuotes, type DiffQuote } from "./diffQuotes";
import type { PrThread } from "@shared/prDiscussion";
import { Threads } from "./PrDiscussion";
import { cutAtThreads, placeThreads } from "./prThreads";

export interface Display {
  split: boolean;
  wrap: boolean;
  code: CodeColors;
}
type Side = "old" | "next";
type PickLine = (side: Side, line: number, extend: boolean, contextLine?: number) => void;
const text = (s: string) => s.replace(/\r?\n$/, "");
const CHUNK = 60;


function highlighted(value: string, tokens: ThemedToken[] | undefined, marks: number[][]) {
  let offset = 0;
  return (tokens?.length ? tokens : [{ content: value, color: undefined }]).map(({ content, color }, i) => {
    const start = offset;
    offset += content.length;
    if (!marks.length)
      return (
        <span key={i} style={{ color }}>
          {content}
        </span>
      );
    const cuts = [start, ...marks.flat().filter((x) => x > start && x < offset), offset];
    return (
      <span key={i} style={{ color }}>
        {cuts.slice(1).map((end, j) => (
          <span key={j} className={marks.some(([a, b]) => cuts[j] >= a && cuts[j] < b) ? "rounded-sm bg-[var(--mark)]" : undefined}>
            {content.slice(cuts[j] - start, end - start)}
          </span>
        ))}
      </span>
    );
  });
}

const Chunk = memo(function Chunk({
  model,
  start,
  end,
  path,
  display,
  pick,
}: {
  model: Model;
  start: number;
  end: number;
  path: string;
  display: Display;
  pick: PickLine;
}) {
  const { ref, near } = useNearby();
  const { split, wrap, code: colors } = display;
  const [tokens, setTokens] = useState<Partial<Record<Side, Map<number, ThemedToken[]>>>>({});
  const height = useRef(0);
  useEffect(() => {
    if (!near) {
      setTokens((t) => (t.next || t.old ? {} : t));
      return;
    }
    let live = true;
    const handle = setTimeout(() => {
      for (const side of ["old", "next"] as const) {
        const indices = model.rows.slice(start, end).flatMap((row) => (row[side] ? [row[side]!] : []));
        if (!indices.length) continue;
        const code = indices.map((n) => text(model[side][n - 1])).join("\n");
        void codeToTokens(code, { lang: language(path), ...colors, tokenizeMaxLineLength: 4000 })
          .then(({ tokens }) => {
            if (live) setTokens((t) => ({ ...t, [side]: new Map(indices.map((n, i) => [n, tokens[i]])) }));
          })
          .catch(() => {});
      }
    }, 15);
    return () => {
      live = false;
      clearTimeout(handle);
    };
  }, [model, near, start, end, path, colors]);
  useEffect(() => {
    if (!near) return;
    const observer = new ResizeObserver(([entry]) => (height.current = entry.contentRect.height));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [near]);
  const rows = model.rows.slice(start, end);
  const count = split ? rows.length : rows.reduce((n, r) => n + 1 + Number(r.change && !!r.old && !!r.next), 0);
  const marksByRow = useMemo(
    () =>
      near
        ? model.rows
            .slice(start, end)
            .map((r) => (r.change && r.old && r.next ? wordRanges(text(model.old[r.old - 1]), text(model.next[r.next - 1])) : { old: [], next: [] }))
        : [],
    [model, start, end, near],
  );
  function line(row: Row, side: Side, marks: number[][]) {
    const n = row[side],
      removed = side === "old";
    if (!n) return <div className="bg-muted/40" />;
    const raw = model[side][n - 1];
    // An aligned context line can still differ when whitespace is ignored.
    const quoteSide = row.change || raw !== model.next[row.next! - 1] ? side : "next";
    const quoteLine = row[quoteSide]!;
    const gutter = (value?: number) => <span className="w-[5ch] shrink-0 text-right text-muted-foreground select-none">{value}</span>;
    return (
      <div
        data-line={quoteLine}
        data-quote-side={quoteSide}
        data-side={side}
        className={cn(
          "flex min-h-5",
          split && !wrap && "overflow-x-auto",
          row.change &&
            (removed
              ? "bg-destructive/10 [--mark:color-mix(in_srgb,var(--destructive-fill)_var(--diff-word),transparent)]"
              : "bg-success/10 [--mark:color-mix(in_srgb,var(--success-fill)_var(--diff-word),transparent)]"),
        )}
      >
        <button
          title="Select line · Shift-click for range"
          className="flex shrink-0 gap-1 hover:bg-accent"
          onClick={(e) => pick(side, n, e.shiftKey, quoteSide !== side ? quoteLine : undefined)}
        >
          {split ? (
            gutter(n)
          ) : (
            <>
              {gutter(!row.change || removed ? row.old : undefined)}
              {gutter(!row.change || !removed ? row.next : undefined)}
            </>
          )}
          <span className={cn("w-4", removed ? "text-destructive" : "text-success")}>{row.change ? (removed ? "−" : "+") : ""}</span>
        </button>
        <code
          className={cn("flex-1", wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre")}
          onClick={(e) => {
            if (window.getSelection()?.isCollapsed) pick(side, n, e.shiftKey, quoteSide !== side ? quoteLine : undefined);
          }}
        >
          {highlighted(text(raw), tokens[side]?.get(n), marks)}
          {!raw.endsWith("\n") && (
            <span className="text-warning select-none" title="No final newline">
              {" "}
              ⏎̸
            </span>
          )}
        </code>
      </div>
    );
  }
  return (
    <div ref={ref} style={!near ? { height: height.current || count * 20 } : undefined}>
      {near &&
        rows.map((r, i) => {
          const marks = marksByRow[i];
          return (
            <div key={i} className={split ? "grid grid-cols-2 divide-x" : undefined}>
              {(split || (r.change && r.old)) && line(r, "old", marks.old)}
              {(split || r.next) && line(r, "next", marks.next)}
            </div>
          );
        })}
    </div>
  );
});

export const ReviewDiff = memo(function ReviewDiff({
  input,
  path,
  previousPath,
  display,
  select,
  threads,
  placeable,
}: {
  input: ModelInput;
  path: string;
  previousPath: string | null;
  display: Display;
  select: (quotes: DiffQuote[]) => void;
  /** The PR's review threads on this file, and whether their lines are this diff's. */
  threads: PrThread[];
  placeable: boolean;
}) {
  const [result, set] = useState<{ input: ModelInput; model: Model }>();
  const [error, fail] = useState(false);
  const [full, toggle] = useState(false);
  const [extra, expand] = useState<Record<number, number>>({});
  const anchor = useRef<{ side: Side; n: number } | null>(null);
  useEffect(() => {
    expand({});
    toggle(false);
    anchor.current = null;
    const worker = new Worker(new URL("./reviewWorker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      set({ model: data, input });
      worker.terminate();
    };
    worker.onerror = () => fail(true);
    worker.postMessage(input);
    return () => worker.terminate();
  }, [input]);
  const sinceViewed = input.since && input.viewed !== null;
  const oldPath = sinceViewed ? path : (previousPath ?? path);
  const pick = useCallback(
    (side: Side, n: number, extend: boolean, contextLine?: number) => {
      if (!result) return;
      const { model } = result;
      const first = extend && anchor.current?.side === side ? anchor.current.n : n;
      anchor.current = { side, n: first };
      // Keep the physical gutter as the anchor even when a single unchanged
      // line is quoted from its equivalent location on the new side.
      if (first === n && contextLine !== undefined) {
        select([{ path, start: contextLine, removed: false, lines: [text(model.next[contextLine - 1])] }]);
        return;
      }
      const start = Math.min(n, first);
      const removed = side === "old";
      select([{ path: removed ? oldPath : path, start, removed, lines: model[side].slice(start - 1, Math.max(n, first)).map(text), ...(removed && sinceViewed && { sinceViewed }) }]);
    },
    [result, path, oldPath, sinceViewed, select],
  );
  if (error) return <><p>Couldn’t render diff.</p><Threads threads={threads} under="file" /></>;
  if (!result || result.input !== input) return <p className="p-2">Comparing…</p>;
  const { model } = result;
  const ranges = model.hunks.length ? contextRanges(model, full, extra) : [];
  const { rows, above } = placeThreads(threads, model, ranges, placeable, !sinceViewed);
  if (!model.hunks.length) return <Threads threads={above} under="file" />;
  function more(index: number, count: number) {
    return (
      count > 0 && (
        <button
          className="w-full bg-muted/50 py-1 text-muted-foreground hover:bg-accent"
          onClick={() => expand({ ...extra, [index]: (extra[index] ?? 0) + 20 })}
        >
          {index % 2 ? "↓" : "↑"} Show {Math.min(count, 20)} more lines
        </button>
      )
    );
  }
  return (
    <div
      onMouseUp={(e) => {
        const selection = window.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return;
        const range = selection.getRangeAt(0);
        if (!e.currentTarget.contains(range.commonAncestorContainer)) {
          select([]);
          return;
        }
        const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-quote-side]"));
        const selected = rows.flatMap((row) => {
          const code = row.querySelector("code")!;
          if (!range.intersectsNode(code)) return [];
          if (range.endOffset === 0 && code.contains(range.endContainer)) {
            const prefix = range.cloneRange();
            prefix.setStart(code, 0);
            if (!prefix.toString()) return [];
          }
          const side = row.dataset.quoteSide as Side;
          const line = Number(row.dataset.line);
          return [{ line, removed: side === "old", text: text(model[side][line - 1]) }];
        });
        select(diffQuotes(selected, path, oldPath, sinceViewed));
      }}
    >
      <div className="flex items-center gap-2 px-3 py-1 text-muted-foreground">
        {model.fallback
          ? "Large rewrite · showing all lines"
          : sinceViewed
            ? "Since viewed"
            : ""}
        <button className="ml-auto shrink-0 hover:underline" onClick={() => toggle(!full)}>
          {full ? "Show hunks" : "View full file"}
        </button>
      </div>
      <Threads threads={above} under="file" />
      {ranges.map(([start, end], i) => {
        const first = model.rows[start];
        return (
          <div key={i} data-hunk className="scroll-mt-10">
            {!full && more(i * 2, start - (ranges[i - 1]?.[1] ?? 0))}
            <div className="bg-info/10 px-3 py-1 font-mono text-info">
              @@ −{first?.old ?? "·"} +{first?.next ?? "·"} @@
            </div>
            <div className="@container overflow-x-auto">
              <div className={cn("font-mono text-xs leading-5", !display.wrap && !display.split && "min-w-max")}>
                {cutAtThreads([start, end], rows).map((piece) => (
                  <Fragment key={piece.start}>
                    {Array.from({ length: Math.ceil((piece.end - piece.start) / CHUNK) }, (_, j) => (
                      <Chunk
                        key={piece.start + j * CHUNK}
                        start={piece.start + j * CHUNK}
                        end={Math.min(piece.end, piece.start + (j + 1) * CHUNK)}
                        path={path}
                        model={model}
                        display={display}
                        pick={pick}
                      />
                    ))}
                    {/* As wide as the panel, however far the code scrolls sideways. */}
                    {piece.threads.length > 0 && <div className="sticky left-0 w-[100cqw]"><Threads threads={piece.threads} under="line" /></div>}
                  </Fragment>
                ))}
              </div>
            </div>
            {!full && more(i * 2 + 1, (ranges[i + 1]?.[0] ?? model.rows.length) - end)}
          </div>
        );
      })}
    </div>
  );
});
