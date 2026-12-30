import { ChevronDown, ChevronUp, History, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { StoredEvent } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { findInChat, prepareChat, turnEntries, turnStarts } from "./chatHistory";
import { isMac } from "./shortcuts";
import { isPlainEscape } from "./chatEscape";
import { timeOnDay } from "./time";
import type { MessageFocus } from "./Timeline";
import type { Item } from "./timelineItems";
import { OVERLAY, SIDE_CHAT } from "./typeToFocus";

/** A jump from elsewhere (sidebar, quote) replaces the last local jump and its search. */
export function useChatNavigation(items: Item[], external: MessageFocus | undefined, openAgent: string | null) {
  const [local, setLocal] = useState<{ external?: MessageFocus; focus?: MessageFocus; query?: string; index?: number; steps?: number }>();
  const child = local?.focus?.source?.agent;
  const reset = local && (local.external !== external || (child && child !== openAgent));
  const query = local?.query ?? "";
  const term = query.trim();
  const [replies] = useState(() => new Map<string, string>());
  const [started, start] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!started || ready) return;
    const controller = new AbortController();
    void prepareChat(items, replies, controller.signal).then(() => {
      if (!controller.signal.aborted) setReady(true);
    });
    return () => controller.abort();
  }, [started, ready, items, replies]);
  const pending = !!term && !ready;
  const results = useMemo(() => findInChat(items, ready ? term : "", replies), [items, ready, term, replies]);
  const { count } = results;
  // Start at the newest match. Keep that selection as new replies arrive.
  // Enter can arrive before the first search completes. Apply those steps
  // to the newest match of this query only.
  const newest = count ? (count - 1 + (local?.steps ?? 0) % count + count) % count : -1;
  const index = Math.min(local?.index ?? newest, count - 1);
  if (reset) setLocal(undefined);
  else if (count && index !== local?.index) setLocal({ external, query, index });
  const match = results.at(index);
  // Keep the focus object stable on live updates so they don't pull the reader back.
  const key = match?.key;
  const occurrence = match?.occurrence;
  const occurrences = match?.occurrences;
  const found = useMemo<MessageFocus | undefined>(() => key && occurrence !== undefined && occurrences
    ? { seq: parseInt(key, 10), match: { key, occurrence, occurrences, query: term } } : undefined,
    [key, occurrence, occurrences, term, local]);
  return {
    target: local ? found ?? local.focus : external,
    jump: (focus: MessageFocus) => setLocal({ external, focus }),
    query, count, index, match, pending,
    prepare: () => start(true),
    change: (query: string) => { start(true); setLocal({ external, query }); },
    step: (delta: number) => {
      if (pending) setLocal(previous => ({ external, query, steps: (previous?.steps ?? 0) + delta }));
      else if (count) setLocal({ external, query, index: (index + delta + count) % count });
    },
  };
}

const PAGE = 40;

export function ChatNavigation({ nav, items, events, incomplete }: {
  nav: ReturnType<typeof useChatNavigation>;
  items: Item[];
  events: StoredEvent[];
  incomplete: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const jumping = useRef(false);
  const [open, setOpen] = useState(false);
  const [includeThreads, setIncludeThreads] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const firstEarlier = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (limit > PAGE) firstEarlier.current?.focus();
  }, [limit]);
  const entries = useMemo(() => open ? turnEntries(items, turnStarts(events), includeThreads) : [],
    [open, items, events, includeThreads]);
  useEffect(() => {
    function find(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f" ||
        (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return;
      if (!input.current?.offsetParent || document.querySelector(OVERLAY) ||
          (e.target instanceof Element && e.target.closest(SIDE_CHAT))) return;
      e.preventDefault();
      input.current.focus();
      input.current.select();
    }
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);

  const { query, count, index, change, step, match } = nav;
  const end = match && match.offset + match.query.length;
  return (
    <div className="@container mx-auto w-full max-w-3xl px-6 pt-2 max-md:px-3">
      <div className="flex items-center gap-2">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" variant="outline" aria-label="Turn timeline" title="Turn timeline">
              <History /><span className="@max-[22rem]:hidden">Turns</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent onCloseAutoFocus={event => {
            if (jumping.current) event.preventDefault();
            jumping.current = false;
          }} align="start" aria-label="Turn timeline" className="flex max-h-[min(32rem,var(--radix-popover-content-available-height))] w-96 max-w-[94vw] flex-col p-0">
            <div className="border-b px-4 pt-3">
              <h2 className="text-sm font-semibold">Turn timeline</h2>
              <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                <Checkbox checked={includeThreads} onCheckedChange={checked => { setIncludeThreads(checked === true); setLimit(PAGE); }} />
                Include messages from other threads
              </label>
            </div>
            <div className="overflow-y-auto overscroll-contain p-1">
              {!entries.length && <p className="p-3 text-sm text-muted-foreground">{includeThreads ? "No turns started by you or another thread." : "No turns started by you."}</p>}
              {entries.slice(0, limit).map((entry, i) => (
                <button type="button" key={entry.key} ref={i === limit - PAGE ? firstEarlier : undefined}
                  className="flex w-full gap-3 rounded-md px-3 py-2 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  onClick={() => { jumping.current = true; setOpen(false); nav.jump({ seq: Number(entry.key), turn: true }); }}>
                  <span className={entry.other ? "mt-1 size-2 shrink-0 rounded-full border border-primary" : "mt-1 size-2 shrink-0 rounded-full bg-primary"} />
                  <span className="min-w-0 flex-1">
                    <span className="flex justify-between gap-2 text-xs text-muted-foreground">
                      {entry.other ? "Another thread" : "You"}
                      {entry.at !== undefined && <span>{timeOnDay(entry.at)}</span>}
                    </span>
                    <span className="mt-1 line-clamp-2 text-sm wrap-anywhere">{entry.preview}</span>
                  </span>
                </button>
              ))}
              {entries.length > limit && <Button type="button" variant="ghost" className="w-full" onClick={() => setLimit(limit + PAGE)}>Show earlier turns</Button>}
            </div>
          </PopoverContent>
        </Popover>
        <InputGroup className="h-8" onKeyDown={e => {
          if (isPlainEscape(e.nativeEvent)) {
            e.preventDefault();
            change("");
            input.current?.blur();
          }
        }}>
          <InputGroupAddon className="@max-[22rem]:hidden"><Search /></InputGroupAddon>
          <InputGroupInput ref={input} value={query} placeholder="Search chat" aria-label="Search chat" maxLength={1024}
            title={isMac ? "Search chat (⌘F)" : "Search chat (Ctrl+F)"} autoComplete="off" spellCheck={false}
            onFocus={nav.prepare} onChange={e => change(e.target.value)} onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                step(e.shiftKey ? -1 : 1);
              }
            }} />
          {query && <InputGroupAddon align="inline-end" className="gap-0">
            <span role="status" className="mr-1 text-xs whitespace-nowrap tabular-nums">{nav.pending ? "Searching…" : count ? `${index + 1} of ${count}` : "No matches"}</span>
            <InputGroupButton size="icon-sm" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!count} onClick={() => step(-1)}><ChevronUp /></InputGroupButton>
            <InputGroupButton size="icon-sm" aria-label="Next match" title="Next match (Enter)" disabled={!count} onClick={() => step(1)}><ChevronDown /></InputGroupButton>
            <InputGroupButton size="icon-sm" aria-label="Clear search" title="Clear search" onClick={() => { change(""); input.current?.focus(); }}><X /></InputGroupButton>
          </InputGroupAddon>}
        </InputGroup>
      </div>
      {incomplete && <p className="pt-1 text-xs text-muted-foreground">Some messages are missing from chat history.</p>}
      {/* Markdown, quoted references and collapsed notices may hide the matching source text. */}
      {match && end !== undefined && <div className="truncate pt-1 text-xs text-muted-foreground">
        {match.offset > 28 && "…"}{match.text.slice(Math.max(0, match.offset - 28), match.offset)}
        <mark className="bg-primary text-primary-foreground">{match.text.slice(match.offset, end)}</mark>
        {match.text.slice(end, end + 80)}{match.text.length > end + 80 && "…"}
      </div>}
    </div>
  );
}
