import { useEffect, useState } from "react";
import type { DesktopState } from "@shared/desktop";
import type { Project, Thread } from "@shared/types";
import { sidebarGroups } from "./threadTree";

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

export function ordered<T extends { id: string }>(items: T[], ids?: string[]) {
  if (!ids?.length) return items;
  const rank = new Map(ids.map((id, i) => [id, i]));
  return items.slice().sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
}

export function machines(peers: DesktopState[], ids?: string[]) {
  const all: { id: string; name: string; host?: DesktopState }[] = [{ id: "local", name: "This Mac" }];
  for (const host of peers) {
    if (!host.online || !host.directory || !host.trustId || !host.device) continue;
    if (!host.directory.projects.some(p => !p.assistant) && !host.directory.threads.some(t => t.assistant)) continue;
    all.push({ id: host.trustId, name: host.name?.trim() || "Mac", host });
  }
  return ordered(all.map(m => m.host && all.some(other => other !== m && other.name === m.name)
    ? { ...m, name: m.name + " · " + m.host.device!.slice(0, 8) } : m), ids);
}

export function organize(layout: Layout, mac: string, source: Project[], rows: Thread[], recent: boolean) {
  const projects = ordered(source.filter(p => !p.assistant), layout.orders[mac]).map(p => ({
    ...p, collapsed: layout.flags[mac + "/fold/" + p.id] ?? (mac === "local" && p.collapsed),
  }));
  const threads = ordered(rows, layout.orders[mac + "/threads"]);
  const groups = sidebarGroups(projects, threads, recent);
  const visible = (g: typeof groups[number]) => !g.project || g.activeThreads.length || layout.flags[mac + "/pin/" + g.project.id];
  return { projects, threads, main: groups.filter(visible), more: groups.filter(g => !visible(g)) };
}
