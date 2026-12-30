import { useEffect, useState } from "react";
import type { DesktopState } from "@shared/desktop";
import type { ApprovalRequest, Project, TaskCounts, Thread, SearchResult } from "@shared/types";
import { waitingOnUser } from "./activity";
import { liveResults } from "./searchView";
import { projectLabels, sidebarGroups } from "./threadTree";

export type Layout = { flags: Record<string, boolean>; orders: Record<string, string[]> };
export function useLayout() {
  const key = "nimis.sidebar.v1";
  const [layout, save] = useState<Layout>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null");
      if (saved?.flags && saved.orders) return saved;
    } catch { /* Start with the owner's original ordering. */ }
    return { flags: {}, orders: {} };
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* Use in-memory preferences. */ }
  }, [layout]);
  return {
    ...layout,
    flag: (id: string, value: boolean) => save(old => ({ ...old, flags: { ...old.flags, [id]: value } })),
    order: (id: string, ids: string[]) => save(old => ({ ...old, orders: { ...old.orders, [id]: ids } })),
  };
}

/** The key in Layout.orders of this Mac's assistants, listed by their homes' ids. */
export const ASSISTANT_ORDER = "local/assistants";

/**
 * The threads with this Mac's assistants first, in the order of their homes in `projects`, so every list
 * agrees. Only an assistant's thread is in a home, so the others keep their order.
 */
export const withAssistantOrder = (threads: Thread[], projects: Project[]) =>
  ordered(threads, projects.filter(p => p.assistant).map(p => p.id), false, t => t.projectId);

export function ordered<T extends { id: string }>(items: T[], ids?: string[], unknownFirst = false, key = (item: T) => item.id) {
  if (!ids?.length) return items;
  const rank = new Map(ids.map((id, i) => [id, i]));
  const fallback = unknownFirst ? -1 : ids.length;
  return items.slice().sort((a, b) => (rank.get(key(a)) ?? fallback) - (rank.get(key(b)) ?? fallback));
}

const givenName = (peer: DesktopState) => peer.name?.trim() || "Computer";
/** What a linked computer is called next to `others`: with its id's start where another has the same name. */
export function computerName(peer: DesktopState, others: readonly DesktopState[]): string {
  const name = givenName(peer);
  return name === "This computer" || others.some((other) => other.trustId !== peer.trustId && givenName(other) === name) ? `${name} · ${peer.device?.slice(0, 8)}` : name;
}

/**
 * This Mac, then each linked Mac, in the saved order. `remote` carries a linked Mac's connection for its
 * status line and basic thread list; `host` is set too when its full directory is listed. A Mac whose full
 * directory has nothing to list (no projects and no assistant) gets no section.
 */
export function machines(peers: DesktopState[], ids?: string[]) {
  const all: { id: string; name: string; host?: DesktopState; remote?: DesktopState }[] = [{ id: "local", name: "This computer" }];
  for (const remote of peers) {
    if (!remote.trustId || !remote.device) continue;
    const directory = remote.online ? remote.directory : undefined;
    if (directory && !directory.projects.some(p => !p.assistant) && !directory.threads.some(t => t.assistant)) continue;
    all.push({ id: remote.trustId, name: computerName(remote, peers), remote, ...(directory && { host: remote }) });
  }
  return ordered(all, ids);
}

/** The Mac sections the user folded, from the sidebar layout's flags. */
export const foldedMacs = (flags: Layout["flags"]) =>
  Object.keys(flags).filter(k => k.startsWith("mac/") && flags[k]).map(k => k.slice(4));

/**
 * What a sidebar section lists and counts. `projects` is set when it lists a full directory (this Mac's or
 * a linked one's); otherwise it shows only its status and basic rows. A linked Mac never borrows this Mac's
 * projects, rows or decisions.
 */
export function macSection(mac: { remote?: DesktopState; host?: DesktopState }, limited: { view?: { approvals: ApprovalRequest[] } } | undefined,
  local: { projects: Project[]; threads: Thread[]; approvals: ApprovalRequest[] }) {
  if (!mac.remote) return local;
  const directory = mac.host?.directory;
  if (directory) return { projects: directory.projects, threads: directory.threads, approvals: directory.approvals };
  return { projects: null, threads: [], approvals: limited?.view?.approvals ?? [] };
}

/** What a section has waiting on the user: approvals to decide, and threads with something new. */
export function sectionNeeds(section: { threads: Thread[]; approvals: ApprovalRequest[] }, tasks: Readonly<Record<string, TaskCounts>> | undefined, isSeen: (t: Thread) => boolean) {
  return {
    decisions: section.approvals.length,
    unread: section.threads.filter(t => t.status !== "awaiting-approval" && waitingOnUser(t, isSeen, tasks?.[t.id])).length,
  };
}

/** How much waits on the user across the linked Macs' sections, leaving out the thread in front of them (`isSeen`). */
export function linkedNeeds(macs: ReturnType<typeof machines>, limited: Record<string, Parameters<typeof macSection>[1]>, isSeen: (trustId: string, threadId: string) => boolean): number {
  return macs.filter(m => m.remote).reduce((n, m) => {
    const section = macSection(m, limited[m.id], { projects: [], threads: [], approvals: [] });
    const approvals = section.approvals.filter(a => !isSeen(m.id, a.threadId));
    const { decisions, unread } = sectionNeeds({ ...section, approvals }, m.host?.directory?.tasks, t => isSeen(m.id, t.id));
    return n + decisions + unread;
  }, 0);
}

/** A phone or browser using Remote access never receives directories, only the basic thread lists. */
export const remoteClient = (state?: DesktopState) => !!state && !state.localName;

/**
 * Whether a linked Mac's threads come from the basic `view` list: it shares only the basic level or runs an
 * older version, or this is a Remote access client. A Mac sharing full history that's still connecting
 * gets its directory shortly, so it doesn't flash a basic list first.
 */
export function needsLimitedView(p: DesktopState, remote: boolean) {
  if (!p.trustId || !p.device || !p.online || p.peerSharing === "off" || !p.features.includes("decisions/1")) return false;
  return remote || (!p.directory && !awaitingDirectory(p, remote));
}

/**
 * A Mac sharing full history with this one that's still connecting: its directory arrives shortly. One that
 * reports a problem may never send it, so it keeps the basic list. Remote access clients never get one.
 */
export const awaitingDirectory = (p: DesktopState, remote: boolean) =>
  !remote && p.online && !p.directory && !p.error && fullExpected(p);

/**
 * Which buffer holds what's typed for a linked Mac's threads. That Mac restarting or being offline keeps
 * it. It's another one, so the old is dropped, once that Mac shares less or more, and none once it ends
 * the pairing or its thread sharing.
 */
export const draftsKey = (p: DesktopState | undefined) =>
  !p?.trustId || p.peerSharing === "off" ? "" : p.trustId + (p.directory || fullExpected(p) ? "/full" : "/basic");

/** A Mac sharing full history with this one. */
const fullExpected = (p: DesktopState) =>
  (p.peerSharing === "view" || p.peerSharing === "control") && p.features.includes("threads/1");

/**
 * Why a linked Mac's threads are limited or missing, or nothing when its full history is listed. `remote`
 * is a Remote access client, which only ever gets the basic lists; `limited` is that Mac's basic list, if
 * fetched yet.
 */
export function peerStatus(state: DesktopState, remote: boolean, limited?: { view?: unknown; stale: boolean }) {
  const off = state.peerSharing === "off";
  if (!state.online) {
    if (off) return "Offline · Thread access unavailable. Check trust on both computers.";
    return /^offline/i.test(state.error ?? "") ? state.error
      : "Offline · " + (state.error || "Threads return once both computers can connect over LAN or Remote access.");
  }
  if (off) return "Not sharing threads with this computer.";
  if (state.directory) return;
  if (!state.features.includes("decisions/1")) return "Threads unavailable. Update both computers.";
  if (awaitingDirectory(state, remote)) return "Connecting…";
  if (limited && !limited.view) return "Threads unavailable. Check the connection and compatible versions.";
  const fuller = remote ? "Open the desktop app for full history."
    : state.features.includes("threads/1") && !fullExpected(state) ? "Enable thread sharing there for full history."
    : "Update both computers for full history.";
  return (limited?.stale ? "Reconnecting… " : "") + (state.error ? state.error + " · " : "") + "Latest messages and approvals only. " + fuller;
}

export const threadPinKey = (mac: string, id: string) => mac + "/thread-pin/" + id;

export function organize(layout: Layout, mac: string, source: Project[], rows: Thread[], recent: boolean) {
  const projects = ordered(source.filter(p => !p.assistant), layout.orders[mac]).map(p => ({
    ...p, collapsed: layout.flags[mac + "/fold/" + p.id] ?? (mac === "local" && p.collapsed),
  }));
  const byProject = new Map<string, Thread[]>();
  for (const t of rows) {
    if (!byProject.has(t.projectId)) byProject.set(t.projectId, []);
    byProject.get(t.projectId)!.push(t);
  }
  const threads = [...byProject].flatMap(([id, list]) => ordered(list, layout.orders[mac + "/threads/" + id], true));
  const groups = sidebarGroups(projects, threads, recent, id => !!layout.flags[threadPinKey(mac, id)]);
  const visible = (g: typeof groups[number]) => !g.project || g.activeThreads.length || layout.flags[mac + "/pin/" + g.project.id];
  return { projects, threads, main: groups.filter(visible), more: groups.filter(g => !visible(g)) };
}

export function searchMacs(macs: ReturnType<typeof machines>, query: string, projects: Project[], threads: Thread[], local: SearchResult[]) {
  const q = query.trim().toLowerCase();
  return macs.flatMap(mac => {
    if (mac.remote && !mac.host) return [];
    const directory = mac.host?.directory;
    const source = directory?.projects ?? projects;
    const labels = projectLabels(source.filter(p => !p.assistant));
    const matches = source.filter(p => !p.assistant && (p.name.toLowerCase().includes(q) || labels.get(p.id)?.toLowerCase().includes(q)));
    const rows = directory?.threads ?? threads;
    const results = directory ? rows.filter(t => t.title.toLowerCase().includes(q)).map(t => ({
      threadId: t.id, title: true, hits: [], hitCount: 0, links: [],
    })) : local;
    const first = liveResults(results, rows)[0]?.result;
    return first || matches.length ? [{ ...mac, matches, labels, rows, source, results, first }] : [];
  });
}
