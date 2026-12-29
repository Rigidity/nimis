// The issues, PRs and tickets linked to a thread: chips in its header, pills on its sidebar
// row, rows in its timeline, and chips for such URLs in messages. linkView.ts holds the logic.

import { Check, ChevronDown, CircleCheck, CircleCheckBig, CircleDashed, CircleDot, Copy, ExternalLink, Eye, FileText, FolderOpen, GitMerge, GitMergeConflict, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Hammer, Image as ImageIcon, MessageSquare, Plus, Ticket, UserRoundCheck, UserRoundX, X, type LucideIcon } from "lucide-react";
import { type ComponentProps, createContext, isValidElement, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { defaultComponents, type ExtraProps } from "streamdown";
import type { ChecksState, GitHubState, LinkKind, PrStatus, ReviewState, ThreadLink } from "@shared/types";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { localLinkTarget } from "@/lib/markdownPlugins";
import { canPreviewLocalImage } from "@shared/localLink";
import { splitReply } from "@shared/messageRefs";
import { canPreviewLocalText, previewKind } from "@shared/textPreview";
import { MessageResponse } from "@/components/ai-elements/message";
import { Callout } from "./Callout";
import { cn } from "@/lib/utils";
import { count } from "./activity";
import { type LocalImage as LoadedImage, useImageRetry, watchLocalImage } from "./localImages";
import { ReplyQuote, TextWithRefs } from "./MessageRefs";
import { useNearby } from "./useNearby";
import { ImageLightbox, sizeChatImage } from "./ToolImages";
import { base64Blob } from "./attachmentFiles";
import { type FilePreview, FilePreviewDialog } from "./FilePreview";
import { machineOf } from "./pairedApi";
import { isPaired } from "./pairedId";
import { showError } from "./errors";
import {
  CHECKS_LABEL,
  CONFLICTS_LABEL,
  doneVerb,
  githubState,
  groupCount,
  groupLabel,
  KIND_NOUN,
  type LinkGroup,
  listTail,
  linkedUrl,
  linkGroups,
  MAX_ROW_PILLS,
  linkTooltip,
  noJiraSite,
  prStatus,
  REVIEW_LABEL,
  rowLinks,
  shortRef,
  textWithItems,
  threadLinkFor,
  unresolvedLabel,
  type UrlItem,
  urlItem,
  writtenText,
} from "./linkView";

/**
 * What links in a thread's view are shown relative to: its project's GitHub repository, the thread's
 * links, and the Jira sites whose ticket URLs show as chips (see jiraSites).
 */
export const LinksContext = createContext<{ repo: string | null; links: ThreadLink[]; jiraSites: string[]; threadId?: string; loadRemoteImages?: boolean; /** Only on the simpler page for an older linked computer. Elsewhere, `machineOf` tells. */ paired?: boolean }>({ repo: null, links: [], jiraSites: [] });

/** The icon and colour for each GitHub state GitHub shows its own way; Jira states and the rest use the kind's icon. */
const STATE_ICON: Partial<Record<`${Exclude<LinkKind, "jira">}:${GitHubState}`, { icon: LucideIcon; className: string }>> = {
  "github-pr:open": { icon: GitPullRequest, className: "text-success" },
  "github-pr:draft": { icon: GitPullRequestDraft, className: "text-muted-foreground" },
  "github-pr:merged": { icon: GitMerge, className: "text-merged" },
  "github-pr:closed": { icon: GitPullRequestClosed, className: "text-destructive" },
  "github-issue:open": { icon: CircleDot, className: "text-success" },
  "github-issue:closed": { icon: CircleCheck, className: "text-merged" },
};

const KIND_ICON: Record<LinkKind, LucideIcon> = { "github-pr": GitPullRequest, "github-issue": CircleDot, jira: Ticket };

/** The icon for an issue, PR or ticket, in its state's colour once its state is known. */
function LinkIcon({ kind, state, className }: { kind: LinkKind; state?: string | null; className?: string }) {
  const github = githubState({ kind, state: state ?? null });
  const shown = github && kind !== "jira" ? STATE_ICON[`${kind}:${github}`] : undefined;
  const Icon = shown?.icon ?? KIND_ICON[kind];
  return <Icon className={cn("size-3.25 shrink-0", shown?.className, className)} />;
}

const CHECKS_ICON: Record<ChecksState, { icon: LucideIcon; className: string }> = {
  passing: { icon: Check, className: "text-success" },
  failing: { icon: X, className: "text-destructive" },
  pending: { icon: CircleDashed, className: "text-warning" },
};

/** Reviews worth an icon; "review required" is the usual state of an open PR, so it has none. */
const REVIEW_ICON: Partial<Record<ReviewState, { icon: LucideIcon; className: string }>> = {
  approved: { icon: UserRoundCheck, className: "text-success" },
  "changes-requested": { icon: UserRoundX, className: "text-destructive" },
};

/**
 * An open PR's conflict with its base, if it has one, its checks (✓, ✗ or running) and, when it's
 * approved or changes were requested, its review, as icons; with `words`, the conflict and review in
 * words too ("conflicts", "approved").
 */
function PrStatusIcons({ pr, words, className }: { pr: PrStatus; words?: boolean; className?: string }) {
  const checks = pr.checks && CHECKS_ICON[pr.checks];
  const review = pr.review && REVIEW_ICON[pr.review];
  return (
    <>
      {pr.conflicts && <GitMergeConflict className={cn("size-3.25 shrink-0 text-destructive", className)} role="img" aria-label={CONFLICTS_LABEL} />}
      {pr.conflicts && words && <span className="text-destructive">conflicts</span>}
      {checks && <checks.icon className={cn("size-3.25 shrink-0", checks.className, className)} role="img" aria-label={CHECKS_LABEL[pr.checks!]} />}
      {review && <review.icon className={cn("size-3.25 shrink-0", review.className, className)} role="img" aria-label={REVIEW_LABEL[pr.review!]} />}
      {review && words && <span className={review.className}>{REVIEW_LABEL[pr.review!].toLowerCase()}</span>}
    </>
  );
}

const copyLink = (url: string) =>
  navigator.clipboard.writeText(url).then(
    () => toast.success("Copied the link"),
    (err: unknown) => showError(err),
  );

/** A link in the thread header: opens in the browser on click, with a menu for the rest. */
function LinkChip({ link, repo, locked }: { link: ThreadLink; repo: string | null; locked: boolean }) {
  const ref = shortRef(link.ref, repo);
  const pr = prStatus(link);
  const body = (
    <>
      <LinkIcon kind={link.kind} state={link.state} />
      <span className="font-medium">{ref}</span>
      {link.role === "reviewing" && <Eye className="size-3! text-muted-foreground/70" role="img" aria-label="reviewing" />}
      {pr && <PrStatusIcons pr={pr} words />}
      {pr?.unresolved ? (
        <span className="flex items-center gap-0.5 text-muted-foreground tabular-nums" role="img" aria-label={unresolvedLabel(pr.unresolved)!}>
          <MessageSquare className="size-3!" />
          {pr.unresolved}
        </span>
      ) : null}
    </>
  );
  const chip = "flex h-full items-center gap-1 rounded-l-[5px] pr-1 pl-1.5 text-foreground/85";
  const setRole = (role: ThreadLink["role"]) => window.nimis.setLinkRole(link.threadId, link.id, role).catch(showError);
  return (
    // Dimmed when the thread only reviews it: someone else's work, there for reference.
    <span className={cn("no-drag inline-flex h-5.5 items-center rounded-md border bg-background", link.role === "reviewing" && "opacity-60 focus-within:opacity-100 hover:opacity-100")}>
      <Tooltip>
        <TooltipTrigger asChild>
          {link.url ? (
            <a href={link.url} target="_blank" rel="noreferrer" className={cn(chip, "hover:bg-accent hover:text-foreground")}>
              {body}
            </a>
          ) : (
            <span className={cn(chip, "text-muted-foreground")} tabIndex={0}>
              {body}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent className="max-w-80 whitespace-pre-line">{linkTooltip(link, machineOf(link.threadId)).join("\n")}</TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="flex h-full items-center rounded-r-[5px] border-l px-0.5 text-muted-foreground/70 hover:bg-accent hover:text-foreground pointer-coarse:px-2 data-[state=open]:bg-accent"
            aria-label={`${link.ref} options`}
          >
            <ChevronDown className="size-3!" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-52">
          {link.url ? (
            <DropdownMenuItem asChild>
              <a href={link.url} target="_blank" rel="noreferrer">
                <ExternalLink /> Open in browser
              </a>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled>
              <ExternalLink /> Open in browser
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={!link.url} onSelect={() => link.url && void copyLink(link.url)}>
            <Copy /> Copy link
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {link.role === "reviewing" ? (
            <DropdownMenuItem disabled={locked} onSelect={() => void setRole("implementing")}>
              <Hammer /> Mark as implementing
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={locked} onSelect={() => void setRole("reviewing")}>
              <Eye /> Mark as reviewing
            </DropdownMenuItem>
          )}
          {link.kind === "github-pr" && link.role === "implementing" && (
            <>
              <DropdownMenuCheckboxItem
                disabled={locked}
                checked={!link.conflictResolution?.paused}
                onCheckedChange={(on) => window.nimis.setConflictResolution(link.threadId, link.id, on).catch(showError)}
              >
                <span>
                  Resolve base conflicts
                  <span className="block text-xs text-muted-foreground">
                    {conflictNote(link.conflictResolution, machineOf(link.threadId))}
                  </span>
                </span>
              </DropdownMenuCheckboxItem>
              {link.conflictResolution?.blocked && !link.conflictResolution.paused && link.conflictResolution.attempts < 3 && (
                <DropdownMenuItem disabled={locked} onSelect={() => void window.nimis.setConflictResolution(link.threadId, link.id, true).catch(showError)}>
                  Allow a paid retry when eligible
                </DropdownMenuItem>
              )}
            </>
          )}
          {link.kind === "github-pr" && link.role === "reviewing" && link.state !== "merged" && (
            <DropdownMenuCheckboxItem
              disabled={locked}
              checked={link.reviewHead !== undefined}
              onCheckedChange={(on) => window.nimis.setAutoReview(link.threadId, link.id, on).catch(showError)}
            >
              <span>
                Re-review on push
                <span className="block text-xs text-muted-foreground">Starts a turn with this thread’s permissions. Usage applies.</span>
              </span>
            </DropdownMenuCheckboxItem>
          )}
          <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => window.nimis.removeLink(link.threadId, link.id).catch(showError)}>
            <X /> Remove link
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** Links an issue, PR or ticket to the thread by URL or ref, from a field the "+" opens. */
function AddLink({ threadId, locked }: { threadId: string; locked: boolean }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [adding, setAdding] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const close = () => {
    setOpen(false);
    setValue("");
  };
  const add = async () => {
    const target = value.trim();
    if (!target || adding || locked) return;
    setAdding(true);
    try {
      await window.nimis.addLink(threadId, target);
      close();
    } catch (err) {
      showError(err);
      // Back to the field to fix it, even if a click elsewhere took the focus while adding.
      field.current?.focus();
    } finally {
      setAdding(false);
    }
  };
  if (open) {
    return (
      <Input
        ref={field}
        className="no-drag h-5.5 w-60 px-1.5 text-xs md:text-xs"
        aria-label="Issue, PR or ticket to link"
        placeholder="URL, owner/repo#12, #12 or ABC-123"
        autoFocus
        // Not disabled, which would drop the focus: after an error the field is ready to retype or Escape.
        readOnly={adding}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => !adding && close()}
        onKeyDown={(e) => {
          if (e.key === "Enter") void add();
          if (e.key === "Escape") close();
        }}
      />
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="no-drag touch-target relative size-5.5 text-muted-foreground" aria-label="Link an issue, PR or ticket" disabled={locked} onClick={() => setOpen(true)}>
          <Plus />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Link an issue, PR or ticket</TooltipContent>
    </Tooltip>
  );
}

/** The thread header's links, and the "+" to add one. `locked` while nothing can be done to the thread. */
export function LinkChips({ threadId, links, repo, locked = false }: { threadId: string; links: ThreadLink[]; repo: string | null; locked?: boolean }) {
  return (
    <span className="flex flex-wrap items-center gap-1 pointer-coarse:gap-1.5">
      {links.map((link) => (
        <LinkChip key={link.id} link={link} repo={repo} locked={locked} />
      ))}
      <AddLink threadId={threadId} locked={locked} />
    </span>
  );
}

/** An open PR's checks and review in a sidebar row, small; nothing for anything else. */
function RowPrStatus({ link }: { link: ThreadLink }) {
  const pr = prStatus(link);
  return pr ? <PrStatusIcons pr={pr} className="size-2.75" /> : null;
}

/**
 * A sidebar row's links (not the ones it only reviews; see rowLinks): a pill for each (icon, short
 * ref, and an open PR's checks and review) when there are few and they fit, else a count of each
 * kind, so issues and tickets aren't counted as PRs, with the checks and review of a kind's only PR.
 * Takes the row's spare width. `machine` is the linked computer the thread is on, which its links don't say in a row.
 */
export function RowLinks({ links: all, repo, machine }: { links: ThreadLink[]; repo: string | null; machine: string | null }) {
  const links = rowLinks(all);
  if (!links.length) return null;
  // A new set of links starts afresh, so its pills are measured once they're on screen.
  return <FittedLinks key={links.map((l) => `${l.id}:${l.ref}`).join() + repo} links={links} repo={repo} machine={machine} />;
}

/** RowLinks once it has links: tries the pills, and keeps their width to know when they fit again. */
function FittedLinks({ links, repo, machine }: { links: ThreadLink[]; repo: string | null; machine: string | null }) {
  const box = useRef<HTMLSpanElement>(null);
  /** How wide the pills are, measured when they first overflow; null until then. */
  const [pillsWidth, setPillsWidth] = useState<number | null>(null);
  const [fits, setFits] = useState(true);
  const pills = links.length <= MAX_ROW_PILLS && fits;
  useLayoutEffect(() => {
    const el = box.current!;
    const check = () => {
      if (pills) {
        if (el.scrollWidth <= el.clientWidth) return;
        setPillsWidth(el.scrollWidth);
        setFits(false);
      } else if (pillsWidth !== null) {
        setFits(el.clientWidth >= pillsWidth);
      }
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [pills, pillsWidth]);
  return (
    <span ref={box} data-slot="row-links" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
      {pills
        ? links.map((link) => <RowPill key={link.id} link={link} repo={repo} machine={machine} />)
        : linkGroups(links).map((group) => <RowGroup key={group.kind} group={group} repo={repo} machine={machine} />)}
    </span>
  );
}

/** Opens a URL from inside a sidebar row, which is a button and so can't hold an anchor; the main process hands it to the system browser. */
const openFromRow = (url: string) => window.open(url, "_blank", "noreferrer");

/** Keeps events in a row's link list from reaching the row through React's tree (the list is portalled, but React bubbles anyway). */
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/**
 * A sidebar row's count of one kind of link: "1/2" when only some are done. A lone link opens on
 * click; several list their links on hover (or click, for touch), each opening in the browser.
 */
function RowGroup({ group, repo, machine }: { group: LinkGroup; repo: string | null; machine: string | null }) {
  const [open, setOpen] = useState(false);
  const label = groupLabel(group);
  const body = (
    <>
      <LinkIcon kind={group.kind} state={group.lead.state} className="size-3" />
      {groupCount(group)}
      {group.count === 1 && <RowPrStatus link={group.lead} />}
    </>
  );
  const className = "flex shrink-0 items-center gap-0.5 rounded-sm px-0.5 text-[11px] tabular-nums text-muted-foreground";
  const clickable = "cursor-pointer hover:bg-background hover:text-sidebar-foreground";
  if (group.count === 1) {
    const url = group.lead.url;
    return (
      <span
        className={cn(className, url && clickable)}
        role={url ? "link" : undefined}
        aria-label={`${label}: ${shortRef(group.lead.ref, repo)}`}
        title={linkTooltip(group.lead, machine).join("\n")}
        onClick={
          url
            ? (e) => {
                e.stopPropagation();
                openFromRow(url);
              }
            : undefined
        }
      >
        {body}
      </span>
    );
  }
  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <span
          className={cn(className, clickable, open && "bg-background text-sidebar-foreground")}
          role="button"
          aria-label={label}
          aria-expanded={open}
          onClick={(e) => {
            // Only opens: a mouse has already opened it by hovering, and a tap outside closes it.
            e.stopPropagation();
            setOpen(true);
          }}
        >
          {body}
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="start"
        className="w-auto max-w-80 min-w-48 p-1"
        onClick={stop}
        onPointerDown={stop}
        onMouseDown={stop}
        onContextMenu={stop}
        onKeyDown={stop}
      >
        <div className="px-2 py-1 text-[11px] text-muted-foreground">{label}</div>
        {group.links.map((link) => {
          const content = (
            <>
              <LinkIcon kind={link.kind} state={link.state} />
              <span className="shrink-0 font-medium">{shortRef(link.ref, repo)}</span>
              {link.title && <span className="min-w-0 truncate text-muted-foreground">{link.title}</span>}
              <RowPrStatus link={link} />
            </>
          );
          const row = "flex min-w-0 items-center gap-1.5 rounded-sm px-2 py-1 text-xs";
          return link.url ? (
            <a key={link.id} href={link.url} target="_blank" rel="noreferrer" title={linkTooltip(link, machine).join("\n")} className={cn(row, "hover:bg-accent hover:text-accent-foreground")} onClick={() => setOpen(false)}>
              {content}
            </a>
          ) : (
            <span key={link.id} className={row} title={noJiraSite(machine)}>
              {content}
            </span>
          );
        })}
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * A link's pill on a sidebar row, opening it in the browser on click rather than opening the thread.
 * The row is a button, which can't hold an anchor, so the pill opens it with window.open (which the
 * main process hands to the system browser). A link with no URL is a plain pill.
 */
function RowPill({ link, repo, machine }: { link: ThreadLink; repo: string | null; machine: string | null }) {
  const url = link.url;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-0.5 rounded-full border border-sidebar-border bg-sidebar-accent/50 px-1.5 text-[10.5px] leading-4 font-medium",
        url && "cursor-pointer hover:border-foreground/25 hover:bg-background hover:text-sidebar-foreground",
      )}
      role={url ? "link" : undefined}
      title={linkTooltip(link, machine).join("\n")}
      onClick={
        url
          ? (e) => {
              e.stopPropagation();
              window.open(url, "_blank", "noreferrer");
            }
          : undefined
      }
    >
      <LinkIcon kind={link.kind} state={link.state} className="size-2.75" />
      {shortRef(link.ref, repo)}
      <RowPrStatus link={link} />
    </span>
  );
}

/** An item's ref in a timeline row, opening it in the browser; plain while it has no URL (a Jira ticket with no known site). */
function RefLink({ url, text, title }: { url: string | null; text: string; title?: string }) {
  const { threadId } = useContext(LinksContext);
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" title={title} className="flex shrink-0 items-center gap-0.5 font-medium text-foreground/85 hover:underline">
      {text}
      <ExternalLink className="size-3" />
    </a>
  ) : (
    <span className="shrink-0 font-medium text-foreground/85" title={noJiraSite(machineOf(threadId))}>
      {text}
    </span>
  );
}

/** A timeline row where an issue, PR or ticket was linked: "Linked PR #12 · reviewing". */
export function LinkedRow({ link }: { link: ThreadLink }) {
  const { repo, links } = useContext(LinksContext);
  // The thread's link as it is now, for its current state.
  const current = threadLinkFor(link.ref, links);
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
      <LinkIcon kind={link.kind} state={current?.state ?? link.state} />
      <span className="shrink-0">Linked {KIND_NOUN[link.kind]}</span>
      <RefLink url={linkedUrl(link, links)} text={shortRef(link.ref, repo)} />
      {link.title && <span className="min-w-0 truncate">{link.title}</span>}
      <span className="shrink-0">· {link.role}</span>
    </div>
  );
}

/** A timeline row where nimis settled the thread because its PRs were done: "Settled because #12 was merged". */
export function AutoSettledRow({ links }: { links: ThreadLink[] }) {
  const { repo } = useContext(LinksContext);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1 px-1 text-xs text-muted-foreground">
      <CircleCheckBig className="mr-0.5 size-3.25 shrink-0" />
      Settled because
      {links.map((link, i) => (
        <span key={link.id} className="flex shrink-0 items-center gap-1">
          <LinkIcon kind={link.kind} state={link.state} />
          <RefLink url={link.url} text={shortRef(link.ref, repo)} title={link.title ?? undefined} />
          {`${doneVerb(link.state)}${listTail(i, links.length)}`}
        </span>
      ))}
    </div>
  );
}

/**
 * A GitHub issue or PR, or Jira ticket, URL in a message, as a compact chip that opens it in the
 * browser. It always shows the ref the URL points at, after any text the link was written with.
 */
function UrlChip({ item, text }: { item: UrlItem; text?: ReactNode }) {
  const { repo, links } = useContext(LinksContext);
  const state = threadLinkFor(item.ref, links)?.state;
  return (
    <a
      href={item.url}
      target="_blank"
      rel="noreferrer"
      title={item.url}
      className="mx-px inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 px-1.5 align-[-0.2em] text-[0.9em] leading-snug font-medium text-foreground no-underline hover:bg-accent"
    >
      <LinkIcon kind={item.kind} state={state} />
      {text && <span className="truncate font-normal">{text}</span>}
      <span className="shrink-0">{shortRef(item.ref, repo)}</span>
      <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
    </a>
  );
}

const DefaultLink = defaultComponents.a;
const InsideLink = createContext(false);

/** Whether the address is on the computer that opens it, as browsers write such addresses. */
const isLoopback = (href: string) => URL.canParse(href) && /^((.+\.)?localhost\.?|127\.[\d.]+|0\.0\.0\.0|\[::1?\]|\[::ffff:(7f[\da-f]{2}:[\da-f]+|0:0)\])$/.test(new URL(href).hostname);

/** Streamdown's link: GitHub issue/PR and Jira ticket URLs as chips, anything else as usual. */
function ResponseLink(props: ComponentProps<"a"> & ExtraProps) {
  const { jiraSites, paired, threadId } = useContext(LinksContext);
  const machine = machineOf(threadId);
  const local = localLinkTarget(props.href);
  if (local) {
    if (paired) return <span title={local.path}>{props.children} (on the paired computer)</span>;
    // The file is over there, so nothing here can show or open the path. Its computer can still send its contents.
    if (machine) {
      if (canPreviewLocalText(local.path) || canPreviewLocalImage(local.path)) return <LocalFileLink url={local.url} path={local.path}>{props.children}</LocalFileLink>;
      return <span title={local.path}>{props.children} <span className="text-muted-foreground">(on {machine})</span></span>;
    }
    const reveal = revealer(local.url);
    if (canPreviewLocalText(local.path) || (reveal && canPreviewLocalImage(local.path))) return <LocalFileLink url={local.url} path={local.path}>{props.children}</LocalFileLink>;
    if (reveal) {
      return (
        <button type="button" className="cursor-pointer text-left" title={`Show ${local.path} in its folder`} onClick={(event) => event.isTrusted && reveal()}>
          <span className="underline underline-offset-2">{props.children}</span>
          <FolderOpen className="ml-0.5 inline size-3.5 align-[-0.15em] text-muted-foreground" aria-hidden />
        </button>
      );
    }
    const view = globalThis.window?.viewLocalLink;
    if (!view) return <span>{props.children} <span className="text-muted-foreground">(desktop app only)</span></span>;
    return (
      <button
        type="button"
        className="cursor-pointer text-left underline underline-offset-2"
        title={local.path}
        onClick={(event) => {
          if (event.isTrusted) void view(local.url).catch(showError);
        }}
      >
        {props.children} <span className="text-muted-foreground">↗ Mac</span>
      </button>
    );
  }
  // Here, it would open whatever this computer has at that port.
  if (machine && props.href && isLoopback(props.href)) return <span title={props.href}>{props.children} <span className="text-muted-foreground">(on {machine})</span></span>;
  const item = urlItem(props.href, jiraSites);
  if (!item) return <DefaultLink {...props} />;
  const plain = plainText(props.children);
  return <UrlChip item={item} text={plain !== null && writtenText(plain, item) === null ? null : props.children} />;
}

/**
 * A link to a local text file or, in the Linux app, an image: opens it (the start of a text file) in a
 * dialog, text formatted by its kind (Markdown, a table, code). The backend decides which files may open
 * (see previewLocalFile and previewLocalImage).
 */
function LocalFileLink({ url, path, children }: { url: string; path: string; children: ReactNode }) {
  const { threadId = "" } = useContext(LinksContext);
  const reveal = isPaired(threadId) ? undefined : revealer(url);
  const image = canPreviewLocalImage(path);
  const Icon = image ? ImageIcon : FileText;
  const preview: FilePreview = image
    ? { kind: "image", read: () => readLocalImage(url, threadId), reveal }
    : {
        kind: previewKind(path) ?? "text", read: () => window.nimis.previewLocalFile(url, threadId), reveal,
        renderMarkdown: renderPreviewMarkdown, html: /\.html?$/i.test(path) ? { url, threadId } : undefined,
      };
  return (
    <FilePreviewDialog title={path.slice(path.lastIndexOf("/") + 1)} detail={path} preview={preview}>
      <button type="button" className="cursor-pointer text-left" title={path}>
        <span className="underline underline-offset-2">{children}</span>
        <Icon className="ml-0.5 inline size-3.5 align-[-0.15em] text-muted-foreground" aria-hidden />
      </button>
    </FilePreviewDialog>
  );
}

async function readLocalImage(url: string, threadId: string): Promise<Blob> {
  const data = await window.nimis.previewLocalImage(url, threadId);
  const [, type, base64] = /^data:([^;]+);base64,(.*)$/.exec(data)!;
  return base64Blob(base64!, type!);
}

/** Shows a linked local item in the file manager; undefined outside the Linux app. */
function revealer(url: string): (() => void) | undefined {
  const reveal = globalThis.window?.revealLocalLink;
  return reveal && (() => void reveal(url).catch(showError));
}

/**
 * A link's text, when it's plain text or elements (such as inline code) that each hold only plain
 * text, as Streamdown gives `[`#12`](url)` and `[ `#12` ](url)`; else null.
 */
function plainText(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) {
    const parts = children.map(plainText);
    return parts.every((p) => p !== null) ? parts.join("") : null;
  }
  if (isValidElement<{ children?: ReactNode }>(children) && typeof children.props.children === "string") return children.props.children;
  return null;
}

function UnavailableImage({ alt, problem }: { alt?: string; problem?: string }) {
  return (
    <span className="inline-block max-w-full text-sm wrap-anywhere text-muted-foreground">
      Image unavailable{alt && ` · ${alt}`}
      {problem && <span className="block text-xs">{problem}</span>}
    </span>
  );
}

function LocalImage({ path, alt }: { path?: string; alt?: string }) {
  const { threadId, paired } = useContext(LinksContext);
  if (path && paired) return <UnavailableImage alt={alt} problem="The file is on the computer that runs this thread. Open the thread there to see it." />;
  if (!path) return <UnavailableImage alt={alt} problem="Only https addresses and plain file paths show, without .., # or ?." />;
  if (!threadId) return <UnavailableImage alt={alt} />;
  return <NearbyImage key={JSON.stringify([threadId, path])} path={path} threadId={threadId} alt={alt} />;
}

type LocalImageProps = { path: string; threadId: string; alt?: string };

function NearbyImage(props: LocalImageProps) {
  const { ref, near, previous } = useNearby<HTMLSpanElement>();
  return (
    <span ref={ref} className="inline-block max-w-full align-middle">
      {near ? <LocalPreview {...props} /> : <span className="block h-16 w-24 max-w-full" style={previous} aria-label="Loading image" />}
    </span>
  );
}

function LocalPreview({ path, threadId, alt }: LocalImageProps) {
  const [image, setImage] = useState<LoadedImage>();
  const retry = useImageRetry(image?.url);
  useEffect(() => watchLocalImage(threadId, path, setImage), [path, threadId, retry]);
  if (!image) return <span className="block h-16 w-24 max-w-full animate-pulse rounded-md bg-muted" aria-label="Loading image" />;
  return <SettledImage image={image} alt={alt} />;
}

export function SettledImage({ image, alt }: { image: LoadedImage; alt?: string }) {
  return image.url ? <ChatImage src={image.url} alt={alt} /> : <UnavailableImage alt={alt} problem={image.problem} />;
}

function ResponseImage({ src, alt }: ComponentProps<"img">) {
  const { loadRemoteImages = true } = useContext(LinksContext);
  // One still being written, or that the reply ended in the middle of, has no address yet.
  if (typeof src !== "string" || !/^https:\/\//i.test(src)) return <span className="text-sm text-muted-foreground">{alt || "Image"}</span>;
  return <ChatImage key={src} src={src} alt={alt} ask={!loadRemoteImages} />;
}

function ChatImage({ src, alt, ask }: { src: string; alt?: string; ask?: boolean }) {
  const linked = useContext(InsideLink);
  const [approved, setApproved] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (failed) return <UnavailableImage alt={alt} problem={src.startsWith("data:") ? "The file is damaged." : "It didn't load from its website."} />;
  if (ask && !approved) {
    if (linked) return <span>{alt || "Linked image"}</span>;
    return (
      <button type="button" className="max-w-full cursor-pointer rounded-md border px-2 py-1 text-sm wrap-anywhere hover:bg-muted" onClick={() => setApproved(true)}>
        Load image from {new URL(src).host}
      </button>
    );
  }
  const image = (
    <img referrerPolicy="no-referrer" src={src} alt={alt || "Image"} className="block max-h-96 max-w-full rounded-md object-contain"
      onLoad={(e) => sizeChatImage(e.currentTarget, 192)} onError={() => setFailed(true)} />
  );
  // A linked image already has a click target. Preserve normal link handling.
  if (linked) return image;
  return (
    <>
      <button type="button" className="max-w-full cursor-zoom-in align-middle" onClick={() => setOpen(true)}>
        {image}
      </button>
      {open && <ImageLightbox url={src} alt={alt || "Image"} onClose={() => setOpen(false)} />}
    </>
  );
}

// Don't let a raw <picture> supply an alternate URL via srcset.
const PREVIEW_COMPONENTS = { a: ResponseLink, img: UnavailableImage, "nimis-image": UnavailableImage, "nimis-callout": Callout, source: () => null };

/** A previewed Markdown file, rendered as replies are, without loading its images. The dialog it's in would block a diagram's fullscreen view. */
export const renderPreviewMarkdown = (text: string) => <MessageResponse components={PREVIEW_COMPONENTS} controls={{ mermaid: { fullscreen: false } }}>{text}</MessageResponse>;

export const RESPONSE_COMPONENTS = {
  ...PREVIEW_COMPONENTS,
  a: (props: ComponentProps<"a"> & ExtraProps) => <InsideLink.Provider value><ResponseLink {...props} /></InsideLink.Provider>,
  img: ResponseImage,
  "nimis-image": LocalImage,
};

/**
 * A user's message as plain text, with its issue, PR and ticket URLs and the messages it references as
 * chips, after the message it replies to. One element, so the chips flow with the text.
 */
export function TextWithLinks({ text }: { text: string }) {
  const { jiraSites } = useContext(LinksContext);
  const { reply, text: rest } = splitReply(text);
  return (
    <div>
      {reply && <ReplyQuote reply={reply} className={cn(rest && "mb-2")} />}
      <TextWithRefs text={rest} render={(part) => textWithItems(part, jiraSites).map((item, i) => (typeof item === "string" ? item : <UrlChip key={i} item={item} />))} />
    </div>
  );
}

/** What the PR menu says about resolving the PR's conflicts, on the linked computer `machine` if it's for a thread there. */
export function conflictNote(state: ThreadLink["conflictResolution"], machine: string | null): string {
  const { attempts = 0, blocked, paused, stopped } = state ?? {};
  if (attempts === 3) return "Limit reached. Resolve manually.";
  const why = !paused ? "" : !stopped ? "Paused until you turn it on here. "
    : blocked ? "Paused by a stop here or in a related thread. Check the last attempt, then turn it on here to allow a retry. "
      : "Paused by a stop here or in a related thread. Turn it on here, or send this thread any message that isn't a stop. ";
  return `${why}Uses paid turns when PR problems, in Settings → Pull requests${machine ? ` on ${machine}` : ""}, is set to fix them. ${3 - attempts} attempts left.`;
}
