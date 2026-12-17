import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, sign, verify, X509Certificate,
} from "node:crypto";
import { z } from "zod";
import { endpoint } from "./desktopLan";

export const serveOrigin = z.string().regex(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/, "Enter an HTTPS Tailscale Serve origin.");
const uuid = z.string().uuid();
const encoded = z.string().regex(/^[\w-]{59}$/);
export const member = z.strictObject({
  id: uuid, name: z.string().min(1).max(128), signing: encoded, exchange: encoded,
  cert: z.string().max(8192), url: serveOrigin.or(z.literal("")), address: z.string().optional(),
});
export type Member = z.infer<typeof member>;
const change = z.strictObject({
  author: uuid,
  action: z.union([
    z.strictObject({ add: member }),
    z.strictObject({ remove: uuid, retained: z.array(uuid) }),
    z.strictObject({ route: z.number().int().positive(), url: serveOrigin.or(z.literal("")), address: z.string().optional() }),
  ]),
  signature: z.string().regex(/^[\w-]{86}$/),
});
const group = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  roots: z.array(member).min(1).max(2),
  changes: z.array(change),
});
export type Group = z.infer<typeof group>;
type Change = z.infer<typeof change>;

function generate(type: "ed25519" | "x25519") {
  const keys = type === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("x25519");
  return {
    public: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    private: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
export const newKeys = () => ({ signing: generate("ed25519"), exchange: generate("x25519") });
export type Keys = ReturnType<typeof newKeys>;
const publicKey = (key: string) => createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" });
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const payload = (id: string, author: string, action: Change["action"]) =>
  Buffer.from(JSON.stringify(["nimis/group/1", id, author, action]));

export function signedChange(keys: Keys, group: Group, author: string, action: Change["action"]): Change {
  const signature = sign(null, payload(group.id, author, action), keys.signing.private).toString("base64url");
  return { author, action, signature };
}

export function checkMember(m: Member) {
  if (m.address) endpoint(m.address);
  new X509Certificate(m.cert);
  if (publicKey(m.signing).asymmetricKeyType !== "ed25519" || publicKey(m.exchange).asymmetricKeyType !== "x25519")
    throw new Error("Invalid device identity.");
  return m;
}

// Roots are pinned by the invitation or authenticated legacy handshake. They
// have no special authority after enrollment. Never replace a local log with
// a peer's snapshot, even if that peer was the original inviter.
export function mergeGroup(local: Group, incoming: unknown) {
  const next = group.parse(incoming);
  if (local.id !== next.id || digest(local.roots) !== digest(next.roots)) throw new Error("Different device group.");
  const changes = new Map(local.changes.map(c => [c.signature, c]));
  for (const c of next.changes) changes.set(c.signature, c);
  const merged = { ...local, changes: [...changes.values()] };
  const result = members(merged);
  // A trusted carrier can relay a previously enrolled signer's tombstone,
  // but cannot vouch for a removal signed by an excluded introduction.
  // Never undo a removal already accepted before learning of the conflict.
  const accepted = merged.changes.filter(({ author, action }, i) =>
    i < local.changes.length || !("remove" in action) || !result.excluded.has(author));
  if (accepted.length === merged.changes.length) return { group: merged, ...result };
  const filtered = { ...local, changes: accepted };
  return { group: filtered, ...members(filtered) };
}

export function members(log: Group) {
  const known = new Map<string, Member>();
  function add(m: Member) {
    if (known.has(m.id)) throw new Error("Duplicate device identity.");
    known.set(m.id, checkMember(m));
  }
  for (const m of log.roots) add(m);
  const removed = new Set<string>();
  const retained = new Map<string, Set<string>>();
  const parents = new Map<string, string>();
  const routes = new Map<string, number>();
  // Each log is in causal order. Union preserves that order, including
  // introductions from peers that have never connected directly before.
  for (const { author, action, signature } of log.changes) {
    const signer = known.get(author);
    if (!signer || !verify(null, payload(log.id, author, action), publicKey(signer.signing), Buffer.from(signature, "base64url")))
      throw new Error("Invalid membership signature.");
    if ("add" in action) {
      add(action.add);
      parents.set(action.add.id, author);
    } else if ("route" in action) {
      if (action.route > (routes.get(author) ?? 0)) {
        routes.set(author, action.route);
        known.set(author, checkMember({ ...signer, url: action.url, address: action.address }));
      }
    } else {
      removed.add(action.remove);
      const prior = retained.get(action.remove);
      retained.set(action.remove, new Set(action.retained.filter(id => !prior || prior.has(id))));
    }
  }
  // A concurrent introduction by a removed Mac cannot restore its access
  // under another name. Keep only introductions witnessed at removal.
  const excluded = new Set<string>();
  for (const [child, parent] of parents)
    if (excluded.has(parent) || (removed.has(parent) && !retained.get(parent)?.has(child))) excluded.add(child);
  const live = new Map([...known].filter(([id]) => !excluded.has(id) && !removed.has(id)));
  return { known, live, routes, excluded };
}

export function sharedSecret(keys: Keys, groupId: string, me: string, other: Pick<Member, "id" | "exchange">) {
  const secret = diffieHellman({ privateKey: createPrivateKey(keys.exchange.private), publicKey: publicKey(other.exchange) });
  return Buffer.from(hkdfSync("sha256", secret, groupId, [me, other.id].sort().join("/"), 32)).toString("base64url");
}

// Keep the application payload private even if a Serve hostname changes
// hands. Bind replies to one request and commands to the receiver's boot.
export function seal(secret: string, context: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "base64url"), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}
export function open(secret: string, context: string, value: string) {
  const raw = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", Buffer.from(secret, "base64url"), raw.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString());
}

export const parseGroup = (value: unknown) => group.parse(value);

// Send a returning removed device only the evidence of its removal, never
// later additions or any application data.
export function removalProof(log: Group, id: string) {
  const required = new Set([id]);
  const ancestors = new Set([id]);
  for (const c of [...log.changes].reverse())
    if ("add" in c.action && ancestors.has(c.action.add.id)) ancestors.add(c.author);
  const changes: Change[] = [];
  for (const c of [...log.changes].reverse()) {
    if ("route" in c.action) continue;
    if ("remove" in c.action ? !ancestors.has(c.action.remove) : !required.has(c.action.add.id)) continue;
    changes.unshift(c);
    required.add(c.author);
  }
  return { ...log, changes };
}
