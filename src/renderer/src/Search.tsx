import { AlarmClock, CircleCheck, Search as SearchIcon, X } from "lucide-react";
import { type ComponentProps, type RefObject, useEffect, useState } from "react";
import type { Project, SearchHit, SearchResult, SnippetPart, Thread } from "@shared/types";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { errorText } from "./errors";
import { LoadFailure } from "./LoadFailure";
import { shortRef } from "./linkView";
import { TONE } from "./status";
import { liveResults, resultMessage, STATE_LABEL, threadState } from "./searchView";
import { ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";

/** Opens a thread, at one of its messages (by seq) or as it was left. */
export type OpenResult = (threadId: string, seq: number | null) => void;

/** The search field at the top of the sidebar. Enter opens the first result; Escape clears the search. */
export function SearchField({
  value,
  onChange,
  onSubmit,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  return (
    <InputGroup className="h-7.5 bg-background/60 dark:bg-background/40">
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
      <InputGroupInput
        ref={inputRef}
        value={value}
        placeholder="Search threads"
        aria-label="Search threads and messages"
        spellCheck={false}
        className="text-sm"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape" && value) {
            e.preventDefault();
            onChange("");
          }
        }}
      />
      {value && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton size="icon-xs" aria-label="Clear search" title="Clear search" onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}>
            <X />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

/** How long typing has to pause before searching. */
const SEARCH_DELAY_MS = 150;

/** What a search found, or why it `failed`. */
interface Found {
  query: string;
  results: SearchResult[];
  failed?: ComponentProps<typeof LoadFailure>;
}

/** The search's results for `query`, refreshed shortly after it stops changing; null until the first ones arrive. */
export function useSearch(query: string): Found | null {
  const [found, setFound] = useState<Found | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setFound(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      window.nimis
        .searchThreads(q)
        .then((results) => current && setFound({ query: q, results }))
        .catch((err) => current && setFound({ query: q, results: [], failed: { text: `Couldn't search your threads. ${errorText(err)}`, retry: () => { setFound(null); setAttempt((n) => n + 1); } } }));
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, attempt]);
  return found;
}

/** What the search found, in place of the sidebar's projects while there's a search. */
export function SearchResults({
  found,
  threads,
  projects,
  activeThreadId,
  onOpen,
}: {
  found: Found | null;
  threads: Thread[];
  projects: Project[];
  activeThreadId: string | null;
  onOpen: OpenResult;
}) {
  if (!found) return <div className="px-3 py-2 text-xs text-muted-foreground/70">Searching…</div>;
  const shown = liveResults(found.results, threads);
  if (!shown.length) return <div className="px-3 py-2 text-xs text-muted-foreground/70">No threads or messages match “{found.query}”.</div>;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {shown.map(({ result, thread }) => (
        <ResultCard
          key={thread.id}
          result={result}
          thread={thread}
          project={projects.find((p) => p.id === thread.projectId)}
          active={activeThreadId === thread.id}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

function StateIcon({ thread }: { thread: Thread }) {
  const state = threadState(thread);
  if (state === "settled") return <CircleCheck className="size-3 shrink-0 text-muted-foreground/60" />;
  if (state === "snoozed") return <AlarmClock className="size-3 shrink-0 text-muted-foreground/60" />;
  return <ThreadStatusIcon indicator={threadIndicator(thread.status, false, undefined)} />;
}

function ResultCard({
  result,
  thread,
  project,
  active,
  onOpen,
}: {
  result: SearchResult;
  thread: Thread;
  project: Project | undefined;
  active: boolean;
  onOpen: OpenResult;
}) {
  const state = threadState(thread);
  const more = result.hitCount - result.hits.length;
  return (
    <div aria-current={active || undefined} className={cn("rounded-md py-1", active && "bg-sidebar-accent/60")}>
      <button
        className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1 text-left hover:bg-sidebar-accent"
        onClick={() => onOpen(thread.id, resultMessage(result))}
        title={thread.title}
      >
        <span className={cn("flex min-w-0 items-center gap-2 text-sm", state === "open" ? "text-sidebar-foreground/85" : "text-sidebar-foreground/60")}>
          <StateIcon thread={thread} />
          <span className={cn("truncate", result.title && "font-medium text-sidebar-foreground")}>{thread.title}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1 pl-5 text-[11px] text-muted-foreground/80">
          <span className="truncate">{project?.name ?? "Unknown project"}</span>
          <span>·</span>
          <span className="shrink-0">{STATE_LABEL[state]}</span>
          {result.links.map((ref) => (
            <span key={ref} className={cn("shrink-0 rounded px-1 font-medium", TONE.info.badge)}>
              {shortRef(ref, project?.githubRepo ?? null)}
            </span>
          ))}
        </span>
      </button>
      {result.hits.map((hit) => (
        <HitRow key={hit.seq} hit={hit} onClick={() => onOpen(thread.id, hit.seq)} />
      ))}
      {more > 0 && (
        <div className="pl-7 text-[11px] text-muted-foreground/60">
          {more} more {more === 1 ? "message" : "messages"}
        </div>
      )}
    </div>
  );
}

function HitRow({ hit, onClick }: { hit: SearchHit; onClick: () => void }) {
  return (
    <button
      className="ml-5 block w-[calc(100%-1.25rem)] rounded-md px-2 py-1 text-left text-xs leading-snug text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
      onClick={onClick}
    >
      <span className="line-clamp-2 break-words">
        <span className="mr-1 font-medium text-muted-foreground/70">{hit.from === "user" ? "You:" : "Claude:"}</span>
        <Snippet parts={hit.snippet} />
      </span>
    </button>
  );
}

function Snippet({ parts }: { parts: SnippetPart[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.match ? (
          <mark key={i} className="rounded-sm bg-warning/25 text-sidebar-foreground">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}
