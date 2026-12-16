import type { ApprovalRequest, Project, Thread, RelaunchInfo, StoredEvent } from "./types";
import type { PrAssignment } from "./workDecision";

export interface DesktopJob {
  device: string;
  title: string;
  closed?: boolean;
  id: string;
  owner: string;
  project: string;
  reason: string;
  status: string;
  thread?: string;
  result?: string;
  pending?: string;
  error?: string;
}
export interface DesktopState {
  lan: { enabled: boolean; discovery: boolean; addresses: string[]; discovered: string[]; error?: string; manual?: string };
  rolling?: RollingUpdate;
  inviteExpires?: number;
  trustId?: string;
  path?: string;
  id: string;
  url?: string;
  device?: string;
  online: boolean;
  error?: string;
  features: string[];
  jobs: DesktopJob[];
  projects: (Pick<Project, "name" | "id" | "githubRepo"> & { work: { id: string; title: string; refs: string[] }[] })[];
}
export interface DesktopView {
  projects: Project[];
  threads: Thread[];
  approvals: ApprovalRequest[];
  /** PR assignments. An older peer may send its tracked work here, which pendingDecisions skips. */
  work: PrAssignment[];
}
export interface RollingUpdate {
  id: string;
  device: string;
  revision: string;
  boot: string;
  commit?: string;
}
export interface DesktopUpdate {
  launchId?: string;
  info: RelaunchInfo | null;
  boot: string;
  previous?: string;
  expected?: string;
  failed?: string;
}
export interface DesktopResponse {
  state?: DesktopState;
  invite?: string;
  trustId?: string;
  view?: DesktopView;
  events?: StoredEvent[];
  update?: DesktopUpdate;
}
export type DesktopAction =
  | { op: "revoke"; trustId: string }
  | { op: "state" }
  | { op: "view"; device: string; trustId: string }
  | { op: "endRolling"; id: string }
  | { op: "lan"; enabled: boolean; discovery: boolean; manual?: string }
  | { op: "invite"; local: string; remote: string; address?: string }
  | { op: "pair"; invite: string; address?: string }
  | { op: "cancel"; id: string }
  | {
      op: "human";
      trustId: string;
      device: string;
      method: "resolveApproval" | "answerQuestion" | "respondDecision" | "shipDecision" | "getEvents";
      args: unknown[];
    }
  | {
      op: "update";
      trustId?: string;
      device: string;
      action: "health" | "build" | "launch";
      rolling?: boolean;
      launchId?: string;
      revision?: string;
      approved?: RelaunchInfo;
      boot?: string;
    };
