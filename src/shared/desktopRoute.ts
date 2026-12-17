import type { DesktopState } from "./desktop";
type Project = DesktopState["projects"][number];
export interface RouteQuery {
  project: string;
  target?: string;
  ref?: string;
  relatedThread?: string;
}
export function desktopRoute(state: DesktopState, local: Project[], query: RouteQuery) {
  const project = query.project.toLowerCase();
  const match = (p: Project) => [p.name, p.githubRepo, p.id].some((v) => v?.toLowerCase() === project);
  const peers = state.peers ?? [state];
  const remote = peers.flatMap(peer => peer.projects.map(p => ({ ...p, device: peer.device })));
  const repos = new Set(
    [...local, ...remote]
      .filter(match)
      .map((p) => p.githubRepo?.toLowerCase())
      .filter(Boolean),
  );
  const same = (p: Project) => match(p) || (!!p.githubRepo && repos.has(p.githubRepo.toLowerCase()));
  const choices = [
    ...local.filter(same).map((p) => ({ ...p, device: state.id })),
    ...remote.filter(same),
  ];
  const owners = choices.flatMap((p) =>
    p.work
      .filter((w) => query.ref && w.refs.some((ref) => ref.toLowerCase() === query.ref!.toLowerCase()))
      .map((w) => ({ device: p.device, worker: w.id })),
  );
  if (owners.length > 1 || (owners.length && query.target && owners[0].device !== query.target))
    return { reason: "Conflicting owners. Confirm before starting anything." };
  if (owners.length) return { ...owners[0], reason: "Already implementing " + query.ref + ". Continue with this owner." };
  const related = query.relatedThread && [...local.map(p => ({ ...p, device: state.id })), ...remote].flatMap(p =>
    p.work.map(w => ({ ...w, device: p.device }))).find(w => w.id === query.relatedThread);
  const repo = choices[0]?.githubRepo?.toLowerCase();
  const last = repo && state.lastUsed?.[repo];
  const preferred = last && peers.some(p => p.device === last && p.online) && choices.some(c => c.device === last) ? last : state.id;
  const device = query.target ?? (choices.length === 1 ? choices[0].device : related ? related.device : preferred);
  const targets = choices.filter((p) => p.device === device);
  if (
    targets.length !== 1 ||
    (!query.target && choices.length > 1 && new Set(choices.map((p) => p.githubRepo?.toLowerCase() ?? p.id)).size > 1)
  )
    return { reason: "Missing or ambiguous repository. Confirm desktop and project ID." };
  return {
    device,
    project: targets[0].id,
    reason: query.target
      ? "Explicit desktop"
      : choices.length === 1
        ? "Only registered checkout"
        : related
          ? "Related work · " + related.id + " " + related.title
          : preferred !== state.id ? "Last used for this repository" : "Shared repository · prefer this desktop",
  };
}
