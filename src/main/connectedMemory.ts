import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { NO_PROJECT, type Thread } from "@shared/types";
import type { AssistantIntegrations } from "./assistantIntegrations";
import type { Store } from "./db";
import { invokeIntegration } from "./integrationAccess";
import { eligiblePrimary } from "./managedAccounts";
import { liveMemoryOwner } from "./memory";

const identifier = z.string().min(1).max(1024).refine(s => !!s.trim());
const documentSource = z.strictObject({
  assistantId: identifier, primaryId: identifier, accountId: identifier, serverId: identifier,
  documentId: identifier, choiceId: z.uuid(), revision: z.int().nonnegative(), expiresAt: z.int().nullable(),
});
export type DocumentSource = z.infer<typeof documentSource>;

interface Document {
  documentId: string;
  modifiedAt: number;
  text: string;
}

interface DocumentPermission {
  readonly signal: AbortSignal;
  // Stop monitoring synchronously, even if the signal has already aborted.
  release(): void;
}

// Only a trusted adapter bound to one live registration may implement this.
// Permission must be checked anew and the signal aborted on loss of access.
// Unsupported if the adapter cannot enforce document access throughout the read.
export interface DocumentAdapter {
  readonly assistantId: string;
  readonly primaryId: string;
  readonly accountId: string;
  readonly serverId: string;
  readonly choiceId: string;
  // Each successful authorization transfers one monitor to the caller.
  // The adapter cleans up its own failed or denied authorization attempts.
  authorize(documentId: string): Promise<DocumentPermission | undefined>;
  read(documentId: string, permission: AbortSignal): Promise<Document>;
}

interface DocumentHost {
  // Authenticated by the host. Never derive these from a tool argument or prompt.
  caller(): { thread: Thread; access: "unrestricted" | "restricted"; role: string | null } | undefined;
  adapter(choiceId: string): DocumentAdapter | undefined;
  approve(source: Readonly<DocumentSource>): Promise<boolean>;
}

type Deliver = (document: Readonly<Document>, fingerprint: string) => void;
type Consent = { source: Readonly<DocumentSource>; adapter: DocumentAdapter; nonce: string };

function key(source: DocumentSource) {
  return JSON.stringify([source.assistantId, source.primaryId, source.accountId, source.serverId, source.documentId]);
}

/** Backend-only. There is no default host, IPC registration or import from saved
 * grants. Forgetting, replacement or restart requires fresh local approval.
 * The host consumes text synchronously at dispatch, never as a reusable result. */
export class ConnectedMemory {
  private readonly consents = new Map<string, Consent>();
  private readonly pending = new Map<string, Consent>();

  constructor(private store: Store, private integrations: AssistantIntegrations, private host?: DocumentHost) {}

  private owner({ assistantId, primaryId }: DocumentSource) {
    const current = this.host?.caller();
    if (!current || current.access !== "unrestricted" || current.role !== null) return;
    const thread = current.thread;
    if (!eligiblePrimary(thread, assistantId) || thread.id !== primaryId || thread.assistantDisabled || thread.settledAt !== null) return;
    const owner = liveMemoryOwner(this.store, thread);
    if (!owner || !eligiblePrimary(owner, assistantId) || owner.assistantDisabled || owner.settledAt !== null ||
        owner.permissionMode !== thread.permissionMode) return;
    return owner;
  }

  // Only the owning local host can forget, even when the grant is already gone.
  forget(source: DocumentSource) {
    if (!this.owner(source)) return false;
    const cancelled = this.pending.delete(key(source));
    return this.consents.delete(key(source)) || cancelled;
  }

  async optIn(input: DocumentSource): Promise<boolean> {
    if (!this.host) return false;
    const parsed = documentSource.safeParse(input);
    if (!parsed.success) return false;
    const source = Object.freeze(parsed.data);
    let adapter;
    try { adapter = this.host.adapter(source.choiceId); } catch { return false; }
    if (!adapter) return false;
    const consent = { source, adapter, nonce: randomUUID() };
    const id = key(source);
    if (this.pending.has(id)) return false;
    try {
      const check = this.prepare(consent, this.pending);
      this.pending.set(id, consent);
      check();
      if (await this.host.approve(source) !== true) return false;
      check();
      this.consents.set(id, consent);
      return true;
    } catch {
      return false;
    } finally {
      if (this.pending.get(id) === consent) this.pending.delete(id);
    }
  }

  private prepare(consent: Consent, registrations: Map<string, Consent>) {
    const { source, adapter } = consent;
    const { assistantId, primaryId, accountId, serverId, choiceId, revision, expiresAt } = source;
    const boundary = this.store.memoryBoundary(primaryId);
    const caller = () => this.owner(source);
    // Reuse the integration layer's generation and permission-change guards.
    // No worker is started and no role is allowed to inherit this capability.
    const policy = this.integrations.prepareWorker(caller, NO_PROJECT);
    // Dispatch pins this revision and intersects the available and granted choices on every check.
    if (this.integrations.getAssistantIntegrationAccess(assistantId, primaryId).revision !== revision) {
      throw new Error("Document memory unavailable.");
    }
    const binding = { assistantId, service: "documents", serverId, accountId, tool: "read_document", operation: "read" as const };
    return () => {
      const { effective } = policy.dispatch();
      if (this.store.memoryBoundary(primaryId) !== boundary ||
          !effective.some(c => c.id === choiceId && c.service === binding.service && c.serverId === serverId &&
            c.accountId === accountId && c.tool === binding.tool && c.operation === binding.operation) ||
          this.host?.adapter(choiceId) !== adapter || adapter.assistantId !== assistantId || adapter.primaryId !== primaryId ||
          adapter.accountId !== accountId || adapter.serverId !== serverId || adapter.choiceId !== choiceId ||
          registrations.get(key(source)) !== consent) {
        throw new Error("Document memory unavailable.");
      }
      if (expiresAt !== null && Date.now() >= expiresAt) {
        registrations.delete(key(source));
        throw new Error("Document memory expired.");
      }
      return { binding, effective };
    };
  }

  recall(source: DocumentSource, deliver: Deliver) {
    return this.use(source, null, deliver);
  }

  inspect(source: DocumentSource, fingerprint: string, deliver: Deliver) {
    if (!fingerprint) return Promise.resolve(false);
    return this.use(source, fingerprint, deliver);
  }

  private async use(input: DocumentSource, expected: string | null, deliver: Deliver) {
    const consent = this.consents.get(key(input));
    if (!consent || consent.source.choiceId !== input.choiceId || consent.source.revision !== input.revision) return false;
    const { source, adapter } = consent;
    let monitor: DocumentPermission | undefined;
    try {
      let document: Document;
      let fingerprint: string;
      try {
        const check = this.prepare(consent, this.consents);
        const { binding } = check();
        monitor = await adapter.authorize(source.documentId);
        if (!monitor || typeof monitor.release !== "function") return false;
        const permission = monitor.signal;
        if (!(permission instanceof AbortSignal) || permission.aborted) return false;
        document = await invokeIntegration(binding, () => {
          const { effective } = check();
          if (permission.aborted) return;
          return { assistantId: binding.assistantId, grants: effective, caller: effective, role: effective,
            available: [{ ...binding, invoke: () => adapter.read(source.documentId, permission) }] };
        });
        if (document.documentId !== source.documentId || typeof document.text !== "string" || document.text.length > 16000 ||
            !Number.isSafeInteger(document.modifiedAt) || !Number.isFinite(new Date(document.modifiedAt).getTime())) return false;
        document = Object.freeze({ documentId: document.documentId, modifiedAt: document.modifiedAt, text: document.text });
        fingerprint = createHash("sha256").update(JSON.stringify([consent.nonce, document])).digest("hex");
        if (expected !== null && fingerprint !== expected) return false;
        check();
        if (permission.aborted) return false;
      } catch {
        return false;
      }
      deliver(document, fingerprint);
      return true;
    } finally {
      // A faulty adapter must not mask a delivery error or invite duplicate delivery.
      try { monitor?.release(); } catch { /* cleanup is best effort */ }
    }
  }
}
