import { createServer, request, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isolatedTest } from "./testIsolation";
import { networkInterfaces } from "node:os";
import { isIPv4 } from "node:net";
import { X509Certificate } from "node:crypto";
import Bonjour from "bonjour-service";
import { generate } from "selfsigned";
import { readBody, sendJson } from "./httpApi";
import type { Store } from "./db";

export function privateIP(ip: string) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip);
}
export function endpoint(value: string) {
  const [ip, port, ...rest] = value.split(":");
  if (!privateIP(ip) || !/^\d{1,5}$/.test(port) || +port < 1024 || +port > 65535 || rest.length)
    throw new Error("Enter a private IPv4 address and port.");
  return value;
}
type Receive = (channel: string, bearer: string, body: unknown) => Promise<unknown>;
export async function serveDesktop(req: IncomingMessage, res: ServerResponse, receive: Receive) {
  const channel = /^\/peer\/v1\/(pair|verify|hello|sync|work|revoke|human|management)$/.exec(req.url ?? "")?.[1];
  const auth = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
  if (!channel || !auth || req.method !== "POST" || req.headers.origin) return sendJson(res, 401, { error: "Unauthorized" });
  try {
    const body = JSON.parse(await readBody(req, channel === "hello" || channel === "verify" ? 4 * 1024 * 1024 : 512 * 1024));
    const value = await receive(channel, auth, body);
    sendJson(res, 200, { value });
  } catch (e) {
    const error = e instanceof Error ? e.message : "Request failed";
    sendJson(res, error === "Unauthorized" ? 401 : 200, { error });
  }
}
const serviceType = "nimis-peer";
export class Lan {
  private server?: Server;
  private bonjour?: Bonjour;
  private browser?: Bonjour.Browser;
  private found = new Map<string, string>();
  private generation = 0;
  private identity?: { key: string; cert: string };
  private pending?: Promise<{ key: string; cert: string }>;
  error?: string;
  constructor(
    private store: Store,
    private id: string,
    private receive: Receive,
    private loopback = false,
  ) {}
  // Discovery follows the enrollment ID. The pinned listener certificate
  // belongs to this installation and survives a cancelled request.
  rename(id: string) {
    this.id = id;
    if (this.bonjour) void this.start(true);
  }
  resetIdentity(id: string) {
    const listening = !!this.server;
    const discovery = !!this.bonjour;
    this.stop();
    this.id = id;
    this.pending = this.identity = undefined;
    this.store.setSetting("desktopIdentity", null);
    if (listening) void this.start(discovery);
  }
  async credentials() {
    return (this.pending ??= (async () => {
      const saved = this.store.getValue<{ key: string; cert: string }>("desktopIdentity");
      if (saved) return (this.identity = saved);
      const pair = await generate([{ name: "commonName", value: this.id }], {
        algorithm: "sha256",
        notAfterDate: new Date(Date.now() + 10 * 365 * 86400000),
      });
      const identity = { key: pair.private, cert: pair.cert };
      this.store.setSetting("desktopIdentity", identity);
      return (this.identity = identity);
    })());
  }
  state() {
    const addr = this.server?.address();
    const ips = !addr ? [] : this.loopback
      ? ["127.0.0.1"]
      : Object.values(networkInterfaces())
          .flat()
          .filter((i) => i && !i.internal && privateIP(i.address))
          .map((i) => i!.address);
    return {
      addresses: addr && typeof addr !== "string" ? ips.map((ip) => ip + ":" + addr.port) : [],
      discovered: [...this.found.values()],
      error: this.error,
    };
  }
  stop() {
    this.generation++;
    this.browser?.stop();
    this.browser = undefined;
    this.bonjour?.destroy();
    this.bonjour = undefined;
    this.found.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.error = undefined;
  }
  async start(discovery: boolean) {
    if (isolatedTest() && !this.loopback) throw new Error("Tests may listen only on loopback.");
    this.stop();
    const version = this.generation;
    try {
      const creds = await this.credentials();
      if (version !== this.generation) return;
      const server = (this.server = createServer({ ...creds, minVersion: "TLSv1.2" }, (req, res) => {
        if (version !== this.generation || !privateIP(req.socket.remoteAddress ?? "")) {
          res.destroy();
          return;
        }
        void serveDesktop(req, res, async (...args) => {
          if (version !== this.generation) throw new Error("LAN disabled");
          return this.receive(...args);
        });
      }));
      server.requestTimeout = 15000;
      server.maxConnections = 24;
      server.on("error", (e) => {
        this.error = e.message;
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.loopback ? 0 : 4781, this.loopback ? "127.0.0.1" : "0.0.0.0", resolve);
      });
      if (version !== this.generation || !discovery || this.loopback) return;
      const failed = (e: Error) => {
        this.error = e.message;
      };
      const dns = (this.bonjour = new Bonjour({}, failed));
      dns.publish({ name: "Nimis " + this.id, type: serviceType, port: 4781, txt: { id: this.id } }).on("error", failed);
      this.refreshDiscovery();
    } catch (e) {
      if (version === this.generation) this.error = String(e);
    }
  }
  // Bonjour suppresses new "up" events for an existing service when only its IP changes.
  // Start a fresh browse for the next pairing attempt without restarting our listener.
  refreshDiscovery() {
    if (!this.bonjour) return;
    this.browser?.stop();
    this.browser = undefined;
    this.found.clear();
    try {
      const browser = (this.browser = this.bonjour.find({ type: serviceType }));
      browser.on("up", (s) => {
        const ip = s.referer?.address,
          id = s.txt?.id;
        if (browser !== this.browser || typeof id !== "string" || id === this.id || !ip || !privateIP(ip) || s.port !== 4781) return;
        if (this.found.size < 32 || this.found.has(id)) this.found.set(id, ip + ":" + s.port);
      });
      browser.on("down", (s) => {
        const id = s.txt?.id;
        if (browser === this.browser && typeof id === "string" && this.found.get(id) === s.referer?.address + ":" + s.port)
          this.found.delete(id);
      });
    } catch (e) {
      this.error = String(e);
    }
  }
  candidates(id: string, manual?: string) {
    return [...new Set([manual, this.found.get(id)].filter((s): s is string => !!s))];
  }
}
export function lanPost(address: string, cert: string, channel: string, bearer: string, body: unknown) {
  const [host, port] = endpoint(address).split(":");
  if (isolatedTest() && host !== "127.0.0.1") throw new Error("Tests may connect only to loopback.");
  const pin = new X509Certificate(cert).fingerprint256;
  return new Promise<any>((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        method: "POST",
        agent: false,
        ca: cert,
        // BoringSSL needs explicit leaf trust for our self-signed non-CA. Only
        // this certificate is trusted, and its fingerprint must still match.
        allowPartialTrustChain: true,
        rejectUnauthorized: true,
        checkServerIdentity: (_, peer) => (peer.fingerprint256 === pin ? undefined : new Error("Wrong desktop certificate")),
        path: "/peer/v1/" + channel,
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        signal: AbortSignal.timeout(12000),
      },
      (res) => {
        readBody(res, 32 * 1024 * 1024)
          .then((raw) => resolve(JSON.parse(raw)))
          .catch(reject);
      },
    );
    let verified = false;
    req.on("socket", (socket) => {
      const wait = setTimeout(() => req.destroy(new Error("LAN unavailable")), 1500);
      socket.once("secureConnect", () => {
        verified = true;
        clearTimeout(wait);
      });
      socket.once("close", () => clearTimeout(wait));
    });
    req.on("error", (e) => {
      if (!verified) e.name = "BeforeDelivery";
      reject(e);
    });
    req.end(JSON.stringify(body));
  });
}
