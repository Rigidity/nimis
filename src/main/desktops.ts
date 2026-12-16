import { createHash, randomBytes, randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { desktopName, type DesktopDirectory, type ThreadAccess } from "@shared/desktop";
import { PairedThreads } from "./pairedThreads";
import { needsAttention, type BackendEvent } from "@shared/types";
import { z } from "zod";
import type { Backend } from "./backend";
import type { Store } from "./db";
import type { Relauncher } from "./relaunch";
import type { DesktopAction, DesktopJob, DesktopResponse, DesktopState, DesktopUpdate } from "@shared/desktop";
import { desktopRoute, type RouteQuery } from "@shared/desktopRoute";
import { isolatedTest } from "./testIsolation";
import { Lan, lanPost, endpoint } from "./desktopLan";
import { leastPermissive, permissionWithin, replyText, type PermissionMode } from "@shared/types";

const address = z
  .string()
  .regex(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/, "Use the HTTPS Tailscale Serve origin without a trailing slash.");
const uuid = z.string().uuid();
const invitation = z.strictObject({
  local: address.or(z.literal("")),
  remote: address.or(z.literal("")),
  address: z.string().optional(),
  cert: z.string().max(8192),
  id: uuid,
  secret: z.string().regex(/^[\w-]{43}$/),
  expires: z.number(),
});
type Invitation = z.infer<typeof invitation>;
const command = z.strictObject({
  id: uuid,
  instruction: z.number().int().optional(),
  workerInstruction: z.number().int().optional(),
  owner: uuid,
  project: uuid,
  reason: z.string().trim().min(1).max(512),
  action: z.enum(["start", "steer", "stop"]),
  operation: uuid,
  text: z.string().max(32000),
  ceiling: z.enum(["default", "acceptEdits", "auto", "bypassPermissions"]),
});
type Command = z.infer<typeof command>;
type Job = DesktopJob & {
  device: string;
  key: string;
  prompt: string;
  queue: Command[];
  reported?: string;
  failures?: string[];
  stops?: boolean;
  humanStop?: boolean;
  workerInstruction?: number;
};
type Receipt = {
  terminal?: { id: string; thread: string; status: string; result?: string; seq?: number | string };
  messages?: string[];
  closed?: boolean;
  thread: string;
  owner: string;
  project: string;
  ceiling: PermissionMode;
  stopped?: boolean;
  hashes?: Record<string, string>;
  seen: Record<string, string>;
};
type Pair = { sharing?: ThreadAccess; cert: string; url: string; device: string; secret: string };
type Journal = {
  rolling?: DesktopState["rolling"];
  launchId?: string;
  launchedFrom?: string;
  inherited?: string[];
  lan?: boolean;
  discovery?: boolean;
  manual?: string;
  id: string;
  pair?: Pair;
  requests?: Record<string, { digest: string; id: string }>;
  jobs: Job[];
  receipts: Record<string, Receipt>;
  projects: DesktopState["projects"];
  previous?: string;
  expected?: string;
  failed?: string;
};
const key = "pairedDesktops.v1";
const capabilities = ["work/1", "decisions/1", "management/1", "threads/1"];
const token = (secret: string, channel: string, to: string) =>
  createHmac("sha256", secret)
    .update(channel + "/" + to)
    .digest("hex");
function match(a: string, b: string) {
  return /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function requireThat(ok: unknown, message = "Desktop unavailable. Refresh and try again."): asserts ok {
  if (!ok) throw new Error(message);
}
const message = (e: unknown) => (e instanceof Error ? e.message : "Desktop unavailable");
type Transport = (url: string, channel: string, bearer: string, body: unknown) => Promise<any>;
async function post(url: string, channel: string, bearer: string, body: unknown) {
  if (isolatedTest()) throw new Error("Tailscale connections are disabled in tests.");
  const response = await fetch(address.parse(url) + "/peer/v1/" + channel, {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) throw new Error("Trust was revoked or pairing is incomplete.");
  if (!response.ok) throw new Error("Desktop unavailable or incompatible.");
  const result = (await response.json()) as { error?: string; value: unknown };
  if (result.error) throw new Error(result.error);
  return result.value;
}

// Pairing errors can travel back to the accepting Mac. Never include addresses or raw exceptions.
function pairingFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ECONNREFUSED") return "Connection refused. Check that Nimis is listening on port 4781.";
  if (code === "EACCES" || code === "EPERM") return "Permission denied. Check Local Network access for Nimis.";
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") return "Check the certificate dates and both Macs’ clocks.";
  if (code?.includes("CERT") || code?.includes("ISSUER") || message(error) === "Wrong desktop certificate")
    return "Could not verify the certificate. Check the selected LAN addresses and use a fresh invitation.";
  if (error instanceof SyntaxError) return "Invalid reply from the LAN address. Check that both Macs are running compatible versions.";
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || (error.cause instanceof Error && error.cause.name === "TimeoutError") ||
      code === "ETIMEDOUT" || error.message === "LAN unavailable")
  )
    return "Last attempt timed out.";
  return "No valid response. Check the LAN address selected on each Mac.";
}

export class Desktops {
  private data: Journal;
  private sharing?: PairedThreads;
  private peerSharing?: ThreadAccess;
  private directory?: DesktopDirectory;
  private alerts = new Map<string, string>();
  private invite?: Invitation;
  private connecting?: Invitation;
  private online = false;
  private error?: string;
  private features: string[] = [];
  private polling = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private boot = randomUUID();
  readonly lan: Lan;
  private path?: string;
  private active = new Set<string>();
  transport: Transport = post;
  constructor(
    private backend: Backend,
    private store: Store,
    private launcher?: Pick<Relauncher, "info" | "build" | "relaunch">,
    loopback = false,
    private emit?: (event: BackendEvent) => void,
  ) {
    this.data = store.getValue<Journal>(key) ?? { id: randomUUID(), jobs: [], projects: [], receipts: {} };
    const access = this.data.pair?.sharing;
    if (access === "control" || access === "view") this.sharing = new PairedThreads(backend, store, access === "control");
    this.lan = new Lan(store, this.data.id, (...args) => this.receive(...args), loopback);
    if (this.data.lan) void this.lan.start(!!this.data.discovery);
    if (this.data.pair) this.schedule(1000);
  }
  private save() {
    this.store.setSetting(key, this.data);
  }
  private tail() {
    return this.store.getValue<{ enabled: boolean }>("remoteAccess")?.enabled;
  }
  private enabled() {
    return !this.stopped && (this.data.lan || this.tail());
  }
  private check(pair = this.data.pair): Pair {
    requireThat(this.enabled() && pair && this.data.pair === pair, "Enable Remote access and pair the desktops first.");
    return pair;
  }
  shutdown() {
    this.lan.stop();
    this.stopped = true;
    clearTimeout(this.timer);
  }
  private schedule(delay = 0) {
    clearTimeout(this.timer);
    if (!isolatedTest() && !this.stopped && this.data.pair) this.timer = setTimeout(() => void this.poll(), delay).unref();
  }
  private bind(url: string, device: string, secret: string, cert: string, manual?: string) {
    requireThat(this.enabled() && !this.data.pair && device !== this.data.id);
    this.data.pair = { url, device, secret, cert };
    this.data.manual = manual;
    this.data.projects = [];
    this.invite = undefined;
    this.save();
    this.schedule();
  }
  private revoke() {
    const p = this.data.pair;
    if (p)
      for (const j of this.data.jobs)
        if (j.device === p.device && !j.closed) {
          j.closed = true;
          j.status = "revoked";
          j.queue = [];
          j.error = "Trust revoked. Check running work on its desktop.";
        }
    this.data.rolling = undefined;
    this.sharing = undefined;
    this.peerSharing = undefined;
    this.setDirectory(undefined);
    this.data.pair = undefined;
    this.data.projects = [];
    this.online = false;
    this.features = [];
    this.error = undefined;
    this.invite = this.connecting = undefined;
    this.save();
    clearTimeout(this.timer);
  }
  private trustId() {
    const secret = this.data.pair?.secret ?? this.invite?.secret;
    return secret ? token(secret, "trust-state", this.data.id) : undefined;
  }
  private expire() {
    if (this.invite && this.invite.expires <= Date.now()) this.invite = undefined;
  }
  private setDirectory(next: DesktopDirectory | undefined) {
    this.directory = next;
    const alerts = new Map<string, string>();
    const machine = desktopName(this.data.pair ?? {});
    for (const t of next?.threads ?? []) {
      if (!needsAttention(t)) continue;
      const id = "paired/" + this.trustId() + "/" + t.id;
      const stamp = t.status === "awaiting-approval"
        ? "approval:" + next!.approvals.find(a => a.threadId === t.id)?.id : String(t.attentionAt);
      alerts.set(id, stamp);
      if (stamp !== this.alerts.get(id)) this.emit?.({
        type: "paired-attention", threadId: id, machine,
        status: t.status,
      });
    }
    for (const threadId of this.alerts.keys())
      if (!alerts.has(threadId)) this.emit?.({ type: "paired-clear", threadId });
    this.alerts = alerts;
  }
  state(owner?: string): DesktopState {
    this.expire();
    const pair = this.data.pair;
    return {
      // Never put the human directory, grant or sharing settings in desktop_work.
      ...(!owner && pair && { sharing: pair.sharing ?? "legacy", peerSharing: this.peerSharing, directory: this.directory }),
      lan: { enabled: !!this.data.lan, discovery: !!this.data.discovery, ...this.lan.state(), manual: this.data.manual },
      rolling: this.data.rolling,
      inviteExpires: this.invite?.expires,
      trustId: this.trustId(),
      path: this.path,
      id: this.data.id,
      url: pair?.url || pair?.device,
      device: pair?.device,
      online: !!this.enabled() && this.online,
      error: this.error,
      features: this.features,
      projects: this.data.projects,
      jobs: this.data.jobs
        .filter((j) => !owner || j.owner === owner)
        .map(({ id, owner, project, reason, status, thread, result, error, queue, device, title, closed, activity }) => ({
          device,
          title,
          closed,
          id,
          owner,
          project,
          reason,
          status,
          thread,
          result,
          error,
          pending: queue[0]?.action,
          activity,
        })),
    };
  }
  private async route(
    url: string,
    id: string,
    cert: string,
    manual: string | undefined,
    channel: string,
    bearer: string,
    body: unknown,
    validate = () => {},
  ) {
    const lanPairing = !url && (channel === "pair" || channel === "verify");
    let lastFailure: string | undefined;
    if (this.data.lan)
      for (const host of this.lan.candidates(id, manual)) {
        validate();
        if (!this.data.lan) break;
        let response;
        try {
          response = await lanPost(host, cert, channel, bearer, body);
        } catch (e) {
          if (lanPairing) lastFailure = pairingFailure(e);
          // Never replay a decision or launch with an uncertain outcome.
          if (
            !(e instanceof Error && e.name === "BeforeDelivery") &&
            ["human", "management"].includes(channel) &&
            !["view", "health"].includes((body as any).op) &&
            (body as any).action !== "health"
          )
            throw e;
          continue;
        }
        this.path = "LAN · " + host;
        if (response.error) throw new Error(response.error);
        return response.value;
      }
    validate();
    if (lanPairing) {
      requireThat(this.data.lan, channel === "pair" ? "LAN is disabled on this Mac." : "LAN is disabled on the inviting Mac.");
      this.lan.refreshDiscovery();
      const direction = channel === "pair" ? "to the inviting Mac" : "back to this Mac";
      const reason = lastFailure ?? "No LAN address available. Check the selection on both Macs.";
      throw new Error(`LAN pairing failed ${direction}. ${reason}`);
    }
    requireThat(url && this.tail(), "Offline. Check LAN addresses or Tailscale Serve.");
    const result = await this.transport(url, channel, bearer, body);
    this.path = "Tailscale";
    return result;
  }
  private async send(channel: string, body: unknown) {
    const p = this.check();
    const result = await this.route(p.url, p.device, p.cert, this.data.manual, channel, token(p.secret, channel, p.device), body, () => {
      if (channel !== "revoke") this.check(p);
      const humanStop = channel === "human" && (body as { op: string }).op === "stopAssignment";
      if (channel === "work" || humanStop) {
        const c = humanStop ? (body as { command: Command }).command : (body as Command);
        const job = this.data.jobs.find((j) => j.id === c.id);
        requireThat(job && job.queue[0] === c, "Assignment changed.");
        if (c.action !== "stop" || !job.humanStop) {
          const lead = this.backend.desktopCaller(c.owner, true);
          requireThat(
            c.instruction === this.store.desktopInstruction(c.owner) && permissionWithin(c.ceiling, lead.permissionMode),
            "Lead changed.",
          );
        }
      }
    }).catch((error) => {
      // A revoke can be lost while offline. A definitive rejection retires
      // cached previews as well as the full view, even between polls.
      if (this.data.pair === p && /revoked|Unauthorized|sharing is disabled/.test(message(error))) {
        this.peerSharing = "off";
        this.setDirectory(undefined);
      }
      throw error;
    });
    this.check(p);
    return result;
  }
  async ui(a: DesktopAction): Promise<DesktopResponse> {
    switch (a.op) {
      case "lan": {
        const manual = !a.enabled || a.manual === undefined ? this.data.manual : a.manual ? endpoint(a.manual) : undefined;
        this.data.lan = a.enabled === true;
        this.data.discovery = this.data.lan && a.discovery === true;
        this.data.manual = manual;
        this.save();
        if (this.data.lan) await this.lan.start(this.data.discovery);
        else this.lan.stop();
        this.schedule();
        return {};
      }
      case "sharing": {
        const pair = this.data.pair;
        requireThat(pair && a.trustId === this.trustId(), "Pairing changed. Refresh first.");
        const access = z.enum(["off", "view", "control", "legacy"]).parse(a.access);
        pair.sharing = access;
        this.sharing = access === "view" || access === "control"
          ? new PairedThreads(this.backend, this.store, access === "control") : undefined;
        this.save();
        return {};
      }
      case "thread": {
        const p = this.check();
        requireThat(p.device === a.device && a.trustId === this.trustId(), "Pairing changed. Reopen the paired thread.");
        requireThat(this.online && this.features.includes("threads/1") && this.directory?.grant === a.grant,
          "Offline or access changed. Reopen the paired thread.");
        const result = await this.send("human", a);
        requireThat(this.directory?.grant === a.grant, "Access changed. Check the owning Mac.");
        return result;
      }
      case "state":
        return { state: this.state() };
      case "invite": {
        if (!a.local && !a.remote)
          requireThat(this.data.lan && a.address, "Enable LAN and choose a private IPv4 address. Check Wi-Fi and the LAN listener.");
        requireThat(
          this.enabled() &&
            !this.data.pair &&
            !this.connecting &&
            ((a.local !== a.remote && a.local && a.remote && this.tail()) || (!a.local && !a.remote && this.data.lan && a.address)),
          "Enable Remote access and enter two different Serve URLs.",
        );
        const { cert } = await this.lan.credentials();
        this.invite = invitation.parse({
          cert,
          address: a.address ? endpoint(a.address) : undefined,
          local: a.local,
          remote: a.remote,
          id: this.data.id,
          secret: randomBytes(32).toString("base64url"),
          expires: Date.now() + 600000,
        });
        return { trustId: this.trustId(), invite: Buffer.from(JSON.stringify(this.invite)).toString("base64url") };
      }
      case "pair": {
        this.expire();
        requireThat(this.enabled() && !this.data.pair && !this.connecting && !this.invite);
        const i = invitation.parse(JSON.parse(Buffer.from(a.invite.trim(), "base64url").toString()));
        requireThat(i.expires > Date.now() && i.id !== this.data.id, "Invitation expired or belongs to this desktop.");
        this.connecting = i;
        try {
          const { cert } = await this.lan.credentials();
          const response = await this.route(i.local, i.id, i.cert, i.address, "pair", token(i.secret, "pair", i.id), {
            id: this.data.id,
            cert,
            address: a.address ? endpoint(a.address) : undefined,
          });
          requireThat(this.connecting === i && response.proof === token(i.secret, "accepted", this.data.id));
          this.bind(i.local, i.id, z.string().length(43).parse(response.secret), i.cert, i.address);
        } finally {
          this.connecting = undefined;
        }
        return {};
      }
      case "revoke": {
        requireThat(a.trustId && a.trustId === this.trustId(), "Trust changed. Refresh before removing it.");
        const p = this.data.pair;
        if (p) void this.send("revoke", {}).catch(() => {});
        this.revoke();
        return {};
      }
      case "cancel": {
        const job = this.data.jobs.find((j) => j.id === a.id);
        requireThat(job);
        this.cancel(job);
        return {};
      }
      case "endRolling":
        requireThat(a.id && a.id === this.data.rolling?.id, "Rolling update changed.");
        this.data.rolling = undefined;
        this.save();
        return {};
      case "update":
        if (a.action !== "health") requireThat(a.trustId === this.trustId(), "Pairing changed. Refresh before updating.");
        if (a.action !== "health" && this.data.rolling)
          requireThat(
            a.rolling && a.launchId === this.data.rolling.id,
            "End the current rolling update or start a fresh rolling build after it.",
          );
        if (a.rolling && a.action !== "health") return this.rollingUpdate(a);
        if (a.device === this.data.id) return this.update(a);
      // fall through
      case "human":
      case "view": {
        const p = this.check();
        requireThat(p.device === a.device && (a.op === "update" || a.trustId === this.trustId()), "Pairing changed. Reopen the paired thread.");
        const channel = a.op === "update" ? "management" : "human";
        requireThat(this.features.includes(channel === "human" ? "decisions/1" : "management/1"), "Waiting for compatible desktop.");
        return this.send(channel, a);
      }
      default:
        throw new Error("Unknown desktop action.");
    }
  }
  async receive(channel: string, bearer: string, body: any): Promise<unknown> {
    requireThat(this.enabled());
    if (channel === "pair" || channel === "verify") {
      const i = channel === "pair" ? this.invite : this.connecting;
      requireThat(i && i.expires > Date.now() && match(bearer, token(i.secret, channel, this.data.id)), "Unauthorized");
      if (channel === "verify") return token(i.secret, "proof", this.data.id);
      const device = uuid.parse(body.id);
      const cert = z.string().max(8192).parse(body.cert);
      const manual = body.address ? endpoint(body.address) : undefined;
      const proof = await this.route(i.remote, device, cert, manual, "verify", token(i.secret, "verify", device), {});
      requireThat(this.invite === i && i.expires > Date.now() && proof === token(i.secret, "proof", device));
      const secret = randomBytes(32).toString("base64url");
      this.bind(i.remote, device, secret, cert, manual);
      return { proof: token(i.secret, "accepted", device), secret };
    }
    const p = this.data.pair;
    requireThat(p && match(bearer, token(p.secret, channel, this.data.id)), "Unauthorized");
    switch (channel) {
      case "revoke":
        this.revoke();
        return {};
      case "hello":
        return { id: this.data.id, features: capabilities, sharing: p.sharing ?? "legacy" };
      case "management":
        return this.update(body);
      case "human":
        if (body.op === "stopAssignment") {
          const c = command.parse(body.command);
          requireThat(c.action === "stop");
          return this.execute(c, p, true);
        }
        if (body.op === "directory" || body.op === "thread") {
          const host = this.sharing;
          requireThat(host && body.device === this.data.id, "Thread sharing is disabled on the owning Mac.");
          if (body.op === "directory") return { directory: host.directory() };
          const check = () => {
            this.check(p);
            requireThat(host === this.sharing && body.grant === host.grant, "Thread access changed. Reopen this thread.");
          };
          check();
          const result = await host.handle(body.request, check);
          check();
          return result;
        }
        if (body.grant !== undefined) requireThat(body.grant === this.sharing?.grant, "Thread access changed.");
        requireThat(p.sharing !== "off", "Thread sharing is disabled on the owning Mac.");
        if (p.sharing === "view")
          requireThat(body.op === "view" || body.method === "getEvents", "View only on the owning Mac.");
        return this.human(body);
      case "work":
        return this.execute(command.parse(body), p);
      case "sync":
        return {
          projects: this.catalog(),
          jobs: z
            .array(uuid)
            .parse(body.ids)
            .map((id) => {
              const operation = body.operations?.[id];
              const receipt = this.data.receipts[p.device + "/" + id];
              const accepted = typeof operation === "string" && receipt?.seen[operation] === "ok" ? operation : undefined;
              return { ...this.snapshot(p, id), accepted };
            }),
        };
      default:
        throw new Error("Unsupported protocol.");
    }
  }
  private human(a: DesktopAction): DesktopResponse {
    const b = this.backend;
    if (a.op === "view")
      return {
        view: { projects: b.listProjects(), threads: b.listThreads(), approvals: b.pendingApprovals(), work: b.listPrAssignments() },
      };
    requireThat(a.op === "human" && a.device === this.data.id);
    const [id, value, reason] = a.args;
    switch (a.method) {
      case "getEvents":
        return {
          events: this.store.listMessageEvents(
            z.string().parse(id),
            value == null ? 20 : 1,
            value == null ? undefined : z.number().int().positive().parse(value) + 1,
          ),
        };
      case "respondDecision":
        b.respondDecision(id as Parameters<Backend["respondDecision"]>[0]);
        break;
      case "resolveApproval":
      case "answerQuestion":
        requireThat(
          b.pendingApprovals().some((r) => r.id === id),
          "Approval expired. Reopen the paired thread.",
        );
        if (a.method === "resolveApproval")
          b.resolveApproval(
            id as string,
            z.boolean().parse(value),
            z
              .string()
              .optional()
              .parse(reason ?? undefined),
          );
        else b.answerQuestion(id as string, z.record(z.string(), z.string()).parse(value));
        break;
      default:
        throw new Error("Unsupported decision.");
    }
    return {};
  }
  private async rollingUpdate(a: Extract<DesktopAction, { op: "update" }>): Promise<DesktopResponse> {
    const p = this.check();
    requireThat(this.features.includes("management/1"), "Incompatible management protocol.");
    if (a.device === p.device && a.action === "build") {
      requireThat(a.boot && a.revision);
      const run = { id: randomUUID(), device: p.device, boot: a.boot, revision: a.revision };
      this.data.rolling = run;
      this.save();
      return this.send("management", { ...a, launchId: run.id });
    }
    const run = this.data.rolling;
    requireThat(run && run.device === p.device && run.id === a.launchId, "Start a fresh rolling build.");
    if (a.device === p.device) {
      const ready = a.approved?.state;
      requireThat(
        a.action === "launch" && ready?.status === "ready" && ready.branch === run.revision && a.boot === run.boot,
        "Review the selected remote build.",
      );
      run.commit = ready.commit;
      this.save();
      return this.send("management", a);
    }
    const { update } = await this.send("management", { op: "update", device: p.device, action: "health" });
    requireThat(
      this.data.rolling === run &&
        run.commit &&
        update?.launchId === run.id &&
        update.boot !== run.boot &&
        update.info?.running.commit === run.commit &&
        !update.failed &&
        update.info.state.status === "idle" &&
        (a.action === "build" ? a.revision === run.commit : a.approved?.state.status === "ready" && a.approved.state.commit === run.commit),
      "Remote startup and revision must be verified before updating this desktop.",
    );
    return this.update(a);
  }
  private async update(a: Extract<DesktopAction, { op: "update" }>): Promise<DesktopResponse> {
    requireThat(a.op === "update" && a.device === this.data.id);
    const p = this.data.pair;
    const info = (await this.launcher?.info()) ?? null;
    if (p) this.check(p);
    const data = this.data;
    if (a.action === "health") {
      const update: DesktopUpdate = {
        launchId: data.launchId,
        boot: this.boot,
        info,
        previous: data.previous,
        expected: data.expected,
        failed: data.failed,
      };
      if (data.expected && data.launchedFrom !== this.boot && info && data.expected !== info.running.commit)
        update.failed = "Running a different revision after restart. Review recovery before continuing.";
      // The launch request can fail during verification, or the launcher can
      // fall back. Only a healthy new boot completes the local rolling step.
      if (
        data.rolling &&
        data.rolling.id === data.launchId &&
        data.expected &&
        data.expected === data.rolling.commit &&
        data.launchedFrom !== this.boot &&
        !update.failed &&
        info?.state.status === "idle" &&
        info.running.commit === data.expected
      ) {
        data.rolling = undefined;
        this.save();
      }
      return { update };
    }
    if (data.rolling) requireThat(a.rolling && a.launchId === data.rolling.id, "End the current rolling update first.");
    requireThat(info && this.launcher && a.boot === this.boot, "Refresh the running version first.");
    if (a.action === "build") {
      const revision = z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,190}$/)
        .parse(a.revision);
      await this.launcher.build(revision);
      data.launchId = a.launchId;
      data.expected = undefined;
      data.failed = undefined;
      this.save();
    } else {
      requireThat(
        a.action === "launch" && info.state.status === "ready" && JSON.stringify(a.approved) === JSON.stringify(info),
        "Build changed. Review again.",
      );
      requireThat(!info.state.warning, "Database compatibility requires local review in Settings.");
      if (a.rolling) requireThat(a.launchId && a.launchId === data.launchId, "Rolling build changed.");
      data.launchId = a.launchId;
      data.launchedFrom = this.boot;
      data.previous = info.running.commit;
      data.expected = info.state.commit;
      data.failed = undefined;
      this.save();
      try {
        await this.launcher.relaunch(null, info.state.macSeal);
      } catch (e) {
        data.failed = message(e);
        this.save();
        throw e;
      }
    }
    return {};
  }
  inherit(child: string, parent?: string) {
    if (parent && this.inbound(parent)) {
      (this.data.inherited ??= []).push(child);
      this.save();
    }
  }
  inbound(id: string) {
    if (this.data.inherited?.includes(id)) return true;
    const roots = new Set(Object.values(this.data.receipts).map((r) => r.thread));
    let t = this.backend.getThread(id);
    while (t) {
      if (roots.has(t.id)) return true;
      t = t.parentId ? this.backend.getThread(t.parentId) : undefined;
    }
    return false;
  }
  private catalog(): DesktopState["projects"] {
    const live = this.backend.listThreads().filter((t) => !t.assistant && t.settledAt === null);
    return this.backend
      .listProjects()
      .filter((t) => !t.assistant)
      .map(({ id, name, githubRepo }) => ({
        id,
        name,
        githubRepo,
        work: live
          .filter((t) => t.projectId === id)
          .map((t) => ({ id: t.id, title: t.title, refs: t.links.filter((l) => l.role === "implementing").map((l) => l.ref) })),
      }));
  }
  inspect(owner: string, query?: RouteQuery) {
    this.backend.activeCaller(owner);
    requireThat(!this.inbound(owner), "Remote work cannot be forwarded.");
    const { lan, path, ...state } = this.state(owner);
    return { ...state, route: query ? desktopRoute(this.state(owner), this.catalog(), query) : undefined };
  }
  submit(
    owner: string,
    input: {
      action: "start" | "steer" | "stop";
      request: string;
      project?: string;
      id?: string;
      text?: string;
      reason?: string;
      device: string;
    },
  ) {
    const p = this.check();
    const caller = this.backend.desktopCaller(owner);
    requireThat(!this.inbound(owner), "Remote work cannot be forwarded.");
    requireThat(p.device === input.device, "Desktop changed.");
    const request = uuid.parse(input.request);
    const requests = (this.data.requests ??= {});
    const digest = createHash("sha256")
      .update(JSON.stringify([owner, p.device, input.action, input.project, input.id, input.text, input.reason]))
      .digest("hex");
    const old = requests[request];
    if (old) {
      requireThat(old.digest === digest, "Request already used with different arguments.");
      return old.id;
    }
    const { action } = input;
    if (action === "start") {
      const { project, reason, text } = input;
      const duplicate = this.data.jobs.find((j) => j.device === p.device && j.project === project && j.prompt === text && !j.closed);
      if (duplicate) {
        requireThat(duplicate.owner === owner, "Already assigned by another lead.");
        const pending = duplicate.queue[0];
        requireThat(
          !duplicate.stops && (pending?.action !== "start" || pending.instruction === this.store.desktopInstruction(owner)),
          "Previous assignment superseded. Cancel and reconcile it before starting again.",
        );
        requests[request] = { digest, id: duplicate.id };
        this.save();
        return duplicate.id;
      }
      requireThat(
        project && reason && text?.trim() && this.data.projects.some((t) => t.id === project),
        "Choose a known project and explain routing.",
      );
      const c = command.parse({
        instruction: this.store.desktopInstruction(owner),
        action,
        id: request,
        operation: request,
        owner,
        project,
        reason,
        text,
        ceiling: caller.permissionMode,
      });
      this.data.jobs.push({
        id: request,
        key: request,
        device: p.device,
        title: c.text.slice(0, 120),
        prompt: c.text,
        owner,
        project,
        reason,
        status: "queued",
        queue: [c],
      });
    } else {
      const j = this.data.jobs.find((j) => j.id === input.id && j.owner === owner && j.device === p.device);
      requireThat(j && !j.closed && !j.stops, "Assignment unavailable.");
      if (action === "stop") {
        requests[request] = { digest, id: j.id };
        this.cancel(j, caller.permissionMode, request);
        return j.id;
      }
      requireThat(j.thread && input.text?.trim(), "Wait for a worker before steering.");
      this.backend.checkDesktopSteering(input.text!);
      j.queue.push(
        command.parse({
          action,
          instruction: this.store.desktopInstruction(owner),
          workerInstruction: j.workerInstruction,
          id: j.id,
          operation: request,
          owner,
          project: j.project,
          reason: j.reason,
          text: input.text,
          ceiling: caller.permissionMode,
        }),
      );
    }
    const id = action === "start" ? request : input.id!;
    requests[request] = { digest, id };
    this.save();
    this.schedule();
    return id;
  }
  // Private feedback on a worker is human direction.
  supersedePending(owner: string) {
    let changed = false;
    for (const job of this.data.jobs) {
      if (job.owner !== owner || job.humanStop) continue;
      for (const c of job.queue) {
        delete c.instruction;
        changed = true;
      }
    }
    if (changed) this.save();
  }
  private cancel(j: Job, ceiling?: PermissionMode, operation: string = randomUUID()) {
    requireThat(!j.closed && j.device === this.data.pair?.device);
    j.queue = [
      command.parse({
        action: "stop",
        instruction: this.store.desktopInstruction(j.owner),
        id: j.id,
        operation,
        owner: j.owner,
        project: j.project,
        reason: j.reason,
        text: "",
        ceiling: ceiling ?? "bypassPermissions",
      }),
    ];
    j.humanStop = ceiling === undefined;
    j.stops = true;
    j.status = "cancellation pending";
    this.save();
    this.schedule();
  }
  private async execute(c: Command, p: Pair, humanStop = false) {
    const k = p.device + "/" + c.id;
    let r = this.data.receipts[k];
    if (!r) {
      requireThat(c.action !== "steer");
      r = this.data.receipts[k] = { thread: randomUUID(), owner: c.owner, project: c.project, ceiling: c.ceiling, seen: {} };
      this.save();
    }
    requireThat(r.owner === c.owner && r.project === c.project);
    if (this.active.has(k)) return { busy: true };
    const hashes = (r.hashes ??= {});
    const hash = createHash("sha256").update(JSON.stringify(c)).digest("hex");
    requireThat(!hashes[c.operation] || hashes[c.operation] === hash, "Operation changed.");
    hashes[c.operation] = hash;
    const previous = r.seen[c.operation];
    if (previous) return { error: previous === "ok" ? undefined : previous };
    if (r.stopped || r.closed) return { error: "Assignment ended." };
    const b = this.backend;
    const thread = b.getThread(r.thread);
    this.active.add(k);
    try {
      // Reserve before entering code that can launch a runner. An interrupted operation
      // with an uncertain outcome must be inspected instead of repeated.
      r.seen[c.operation] = "Delivery interrupted. Check the owning desktop.";
      this.save();
      if (c.action === "start") {
        requireThat(c.id === c.operation && !thread && c.text.trim(), "Invalid start.");
        const mode = leastPermissive(c.ceiling, b.getSettings().defaultPermissionMode);
        requireThat(mode !== "plan", "Desktop is in plan mode.");
        await b.createThread(
          {
            projectId: c.project,
            prompt:
              // @prompt Paired desktop assignment
              "Delegated from " +
              (p.url || p.device) +
              " (" +
              c.id +
              "). Complete the assignment and report to the lead, who can start additional threads.\n" +
              c.text,
              // @endprompt
            workspace: "worktree",
            permissionMode: mode,
          },
          undefined,
          [],
          () => {
            this.check(p);
            requireThat(permissionWithin(mode, b.getSettings().defaultPermissionMode), "Permissions changed.");
          },
          r.thread,
        );
        const first = this.store.listMessageEvents(r.thread, 1)[0]?.event;
        requireThat(first?.kind === "user" && first.uuid, "Missing assignment message.");
        r.messages = [first.uuid];
      } else {
        if (thread)
          requireThat(
            this.ownsTurn(r) &&
              !thread.assistant &&
              thread.projectId === c.project &&
              (humanStop || permissionWithin(thread.permissionMode, leastPermissive(c.ceiling, r.ceiling))),
            "Worker permissions changed.",
          );
        if (c.action === "stop") {
          if (thread) await b.stopDesktopWorker(thread.id);
          r.stopped = true;
        } else {
          requireThat(thread && c.text.trim());
          requireThat(
            c.workerInstruction === this.store.desktopInstruction(thread.id),
            "Worker instructions changed. Review before steering.",
          );
          const uuid = b.steerDesktopWorker(thread.id, c.text);
          requireThat(uuid);
          (r.messages ??= []).push(uuid);
        }
      }
      r.seen[c.operation] = "ok";
    } catch (e) {
      r.seen[c.operation] = message(e);
      return { error: message(e) };
    } finally {
      this.active.delete(k);
      this.save();
    }
    return {};
  }
  private ownsTurn(r: Receipt) {
    for (const { event } of this.store.recentEvents(r.thread, this.store.lastEventSequence(r.thread))) {
      if (event.kind === "user") return !!event.uuid && r.messages?.includes(event.uuid) && !event.fromUser && !event.directEdit;
    }
    return false;
  }
  private snapshot(p: Pair, id: string) {
    const r = this.data.receipts[p.device + "/" + id];
    if (!r) return { id, status: "unknown" };
    const t = this.backend.getThread(r.thread);
    if (t?.snoozedUntil != null && !r.stopped) return { id, thread: r.thread, status: "snoozed" };
    if (r.terminal) return r.terminal;
    if (r.stopped) return { id, status: "stopped" };
    if (this.active.has(p.device + "/" + id)) return { id, status: "running" };
    if (!t || t.assistant || !this.ownsTurn(r)) return { id, status: "unavailable" };
    const status = this.backend.desktopStatus(t);
    const end = this.store.lastSuccessfulEnd(t.id);
    const last = this.store.listMessageEvents(t.id, 1)[0];
    const reply = status === "idle" && this.store.finalReply(t.id, end, last) ? last : undefined;
    const { subagents, otherTasks } = this.backend.desktopTasks(t.id);
    const decisions = this.backend.pendingApprovals().filter(a => a.threadId === t.id);
    const snapshot = {
      activity: { updatedAt: t.updatedAt, tasks: subagents + otherTasks, decisions: decisions.length },
      workerInstruction: this.store.desktopInstruction(t.id),
      id,
      thread: t.id,
      status,
      result:
        status === "idle"
          ? reply
            ? replyText(reply.event).slice(-16000)
            : "No verified final reply. Review the worker."
          : (t.error ?? undefined),
      seq:
        status === "awaiting-approval"
          ? decisions.map(a => a.id).sort().join(",")
          : reply?.seq,
    };
    if (["idle", "error", "stopped"].includes(status)) {
      r.closed = true;
      r.terminal = snapshot;
      this.save();
    }
    return snapshot;
  }
  async poll() {
    if (this.polling || !this.data.pair || this.stopped) return;
    this.polling = true;
    try {
      const p = this.check();
      const hello = await this.send("hello", {});
      requireThat(hello.id === p.device && Array.isArray(hello.features), "Wrong desktop.");
      this.features = capabilities.filter((f) => hello.features.includes(f));
      this.peerSharing = this.features.includes("threads/1") ? hello.sharing : undefined;
      // Retire the old grant before sync, which can fail even after a successful hello.
      if (this.directory && this.peerSharing !== (this.directory.control ? "control" : "view")) this.setDirectory(undefined);
      this.online = true;
      this.error = undefined;
      if (!this.features.includes("work/1")) {
        this.error = "Incompatible work protocol. Review desktop versions.";
        return;
      }
      const jobs = this.data.jobs.filter((j) => j.device === p.device && !j.closed);
      const sync = await this.send("sync", {
        ids: jobs.map((j) => j.id),
        operations: Object.fromEntries(jobs.map((j) => [j.id, j.queue[0]?.operation])),
      });
      if (JSON.stringify(this.data.projects) !== JSON.stringify(sync.projects)) {
        this.data.projects = sync.projects;
        this.save();
      }
      const before = JSON.stringify(jobs);
      const notices = new Map<string, { job: Job; stamp: string }[]>();
      for (const j of jobs) {
        this.check(p);
        const s = sync.jobs.find((item: { id: string }) => item.id === j.id);
        if (s && s.status !== "unknown") {
          j.activity = s.activity;
          j.workerInstruction = s.workerInstruction;
          j.thread = s.thread ?? j.thread;
          j.status = s.status;
          j.result = s.result;
        }
        // The peer may have accepted the operation before the connection dropped.
        // Reconcile that receipt before applying guards for a new delivery.
        if (s?.accepted && s.accepted === j.queue[0]?.operation) {
          j.queue.shift();
          j.error = undefined;
          this.save();
        }
        if (s && ["idle", "error", "stopped"].includes(s.status) && j.queue.length) {
          j.queue = [];
          j.error = "Worker finished before pending operations were confirmed. Review its result.";
          this.save();
        }
        if (
          j.failures?.length &&
          s?.status !== "snoozed" &&
          this.backend.desktopReport(
            j.owner,
            // @prompt Rejected desktop operation
            "Paired desktop assignment " +
              j.id +
              " rejected " +
              j.failures.join(", ") +
              ". The worker may still be running. Check desktop_work before retrying failed operations.",
            // @endprompt
          )
        ) {
          j.failures = undefined;
          this.save();
        }
        const c = j.queue[0];
        if (c) {
          if (c.action !== "stop" || !j.humanStop) {
            try {
              requireThat(
                c.instruction === this.store.desktopInstruction(j.owner),
                "Lead instructions changed. Cancel this delivery and review the assignment.",
              );
              const caller = this.backend.desktopCaller(j.owner, true);
              requireThat(
                permissionWithin(c.ceiling, caller.permissionMode) &&
                  !this.inbound(j.owner) &&
                  this.data.projects.some((t) => t.id === j.project),
                "Project or permissions changed.",
              );
            } catch (e) {
              j.error = message(e);
              j.status = "blocked";
              this.save();
              continue;
            }
          }
          const result =
            c.action === "stop" && j.humanStop
              ? await this.send("human", { op: "stopAssignment", command: c })
              : await this.send("work", c);
          if (j.queue[0] !== c || result.busy) continue;
          j.queue.shift();
          if (result.error && c.action !== "start") (j.failures ??= []).push(c.action + " " + c.operation);
          if (result.error && c.action === "stop") j.stops = false;
          j.error = result.error;
          j.status = result.error ? "failed" : c.action === "stop" ? "stopped" : "delivered";
          this.save();
          continue;
        }
        const stamp = j.status + "/" + s?.seq;
        if (["idle", "error", "stopped", "failed", "unavailable", "awaiting-approval"].includes(j.status) && stamp !== j.reported) {
          const batch = notices.get(j.owner) ?? [];
          batch.push({ job: j, stamp });
          notices.set(j.owner, batch);
        }
      }
      for (const [owner, batch] of notices) {
        const summary = batch.map(({ job }) => job.id + " · " + job.status).join(", ");
        if (
          this.backend.desktopReport(
            owner,
            // @prompt Desktop report
            "Paired desktop " +
              p.device +
              " assignments: " +
              summary +
              ". Check desktop_work, finish pending work and report once.",
            // @endprompt
          )
        ) {
          for (const { job, stamp } of batch) {
            job.reported = stamp;
            if (job.status !== "awaiting-approval" && !job.queue.length) job.closed = true;
          }
          this.save();
        }
      }
      if (before !== JSON.stringify(jobs)) this.save();
      if (this.peerSharing === "view" || this.peerSharing === "control") {
        const { directory } = await this.send("human", { op: "directory", device: p.device });
        this.check(p);
        this.setDirectory(directory);
      }
    } catch (e) {
      this.online = false;
      this.error = message(e);
    } finally {
      this.polling = false;
      this.schedule(this.online ? 4000 : 15000);
    }
  }
}
