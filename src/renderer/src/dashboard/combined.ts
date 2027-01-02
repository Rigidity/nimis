import type { DashboardItem, DashboardSnapshot } from "@shared/dashboard";
import type { DashboardLive } from "@shared/dashboardPage";
import { desktopName, type DesktopState } from "@shared/desktop";
import { prIdentity } from "@shared/workDecision";
import { pairedId, pairedPart, pairedThread } from "../pairedId";

export function pairedItem(trust: string, item: DashboardItem): DashboardItem {
  const id = (value: string) => pairedId(trust, value);
  const part = (value: string) => pairedPart(id(item.threadId!), value);
  const a = item.answer;
  return {
    ...item,
    id: part(item.id),
    threadId: id(item.threadId!),
    projectId: item.projectId && id(item.projectId),
    leadId: item.leadId && id(item.leadId),
    linkedOrigin: undefined,
    answer: a && {
      ...a,
      id: part(a.id),
      itemId: part(a.itemId),
      queuedOn: a.queuedOn && id(a.queuedOn),
      replaces: a.replaces && part(a.replaces),
    },
  };
}

export function combined(peers: readonly DesktopState[], local: DashboardSnapshot | null) {
  const full = peers.filter((p) => p.online && p.trustId && p.directory?.control && p.directory.dashboard);
  const legacy = peers.filter((p) => !full.includes(p));
  const live: Pick<DashboardLive, "open" | "merged"> = { open: {}, merged: {} };
  const threads = full.flatMap((p) =>
    p.directory!.threads.map((t) => ({
      ...pairedThread(p.trustId!, t),
      parentId: t.parentId && pairedId(p.trustId!, t.parentId),
      projectId: pairedId(p.trustId!, t.projectId),
    })),
  );
  const projects = full.flatMap((p) =>
    p.directory!.projects.map((project) => ({
      ...project,
      id: pairedId(p.trustId!, project.id),
      name: desktopName(p) + " · " + project.name,
    })),
  );
  const approvals = full.flatMap((p) => p.directory!.approvals.map((a) => ({ ...a, threadId: pairedId(p.trustId!, a.threadId) })));
  const tasks = Object.fromEntries(full.flatMap((p) => Object.entries(p.directory!.tasks).map(([id, t]) => [pairedId(p.trustId!, id), t])));
  for (const p of full) {
    const id = (v: string) => pairedId(p.trustId!, v);
    const l = p.directory!.dashboard!.live;
    for (const [ref, at] of Object.entries(l.merged)) live.merged[ref] = Math.max(live.merged[ref] ?? 0, at);
    for (const [key, o] of Object.entries(l.open))
      live.open[id(key)] = {
        ...o,
        coordinators: o.coordinators.map(id),
        heardBy: o.heardBy.map(id),
        attendedBy: o.attendedBy?.map((a) => ({ ...a, id: id(a.id) })),
      };
  }
  if (!local || !full.length) return { legacy, connected: !!full.length, threads, projects, approvals, tasks, live, snapshot: local };
  const moved = new Set(full.flatMap((p) => p.readyElsewhere ?? []));
  const snapshot: DashboardSnapshot = {
    ...local,
    items: local.items.filter((i) => i.body.kind !== "ready" || !moved.has(prIdentity(i.pr!)!)),
    closed: [...local.closed],
    actions: [...(local.actions ?? [])],
    edits: Object.fromEntries(Object.entries(local.edits ?? {}).filter(([ref]) => !full.some(p=>p.electedReviews?.includes(ref)))),
    dismissed: [...(local.dismissed ?? [])],
    stale: [...(local.stale ?? [])],
  };
  for (const p of full) {
    const id = (v: string) => pairedId(p.trustId!, v);
    const { snapshot: s } = p.directory!.dashboard!;
    const elected = (ref:string) => !p.electedReviews || p.electedReviews.includes(ref);
    const item = (i: DashboardItem) => ({ ...pairedItem(p.trustId!, i), projectName: desktopName(p) + " · " + i.projectName });
    snapshot.items.push(...s.items.filter(i=>i.body.kind!=="ready" || elected(prIdentity(i.pr!)!)).map(item));
    snapshot.closed.push(...s.closed.map(item));
    snapshot.actions!.push(
      ...(s.actions ?? []).map((a) => ({ ...a, threadId: id(a.threadId), item: a.item && pairedPart(id(a.threadId), a.item) })),
    );
    for (const [ref,edit] of Object.entries(s.edits??{})) if(elected(ref)) snapshot.edits![ref]=edit;
    snapshot.dismissed!.push(...(s.dismissed ?? []).filter(elected));
    snapshot.stale!.push(...(s.stale ?? []));

  }
  return { legacy, connected: true, threads, projects, approvals, tasks, live, snapshot };
}
