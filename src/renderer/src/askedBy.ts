import type { ApprovalRequest } from "@shared/types";

export function externalApproval(request: ApprovalRequest): boolean {
  return request.agentId === "external" || !!request.agentId?.startsWith("codex-agent:");
}

/** Display only. The backend determines whether this decision can be forwarded. */
function reviewerLabel(request: ApprovalRequest): string {
  if (request.agentId?.startsWith("codex-agent:")) return "Reviewer " + request.agentId.slice("codex-agent:".length).slice(-8);
  try {
    const key: unknown = JSON.parse(request.toolUseId);
    if (Array.isArray(key) && key.length === 2 && typeof key[0] === "string" && /^[a-z0-9_-]+$/i.test(key[0])) {
      return "Reviewer " + key[0].slice(-8);
    }
  } catch { /* Older and parent requests have opaque tool IDs. */ }
  return "Request " + request.id.slice(-8);
}

/** Who a pending request comes from, given the thread's own agent or the sub-agent `who` is known to be. */
export function askedBy(request: ApprovalRequest, who?: string): string | undefined {
  const generic = !who || ["Claude", "Claude Code", "Codex", "Sub-agent"].includes(who);
  if (externalApproval(request)) return `External agent · ${generic ? reviewerLabel(request) : who}`;
  return request.agentId && generic ? "Sub-agent" : who;
}
