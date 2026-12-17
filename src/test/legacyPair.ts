import { randomBytes } from "node:crypto";
import type { Backend } from "../main/backend";
import type { Store } from "../main/db";
import { Desktops } from "../main/desktops";

type Host = { backend: Backend; store: Store };

// A shipped v1 database on each end and a wire that ignores new hello fields.
export async function legacyPair(a: Host, b: Host) {
  const secret = randomBytes(32).toString("base64url");
  async function seed(here: Host, there: Host, url: string) {
    const peer = there.backend.desktops;
    const pair = { secret, device: peer.state().id, url, cert: (await peer.lan.credentials()).cert };
    here.store.setSetting("pairedDesktops.v1", { id: here.backend.desktops.state().id, pair, projects: [], jobs: [], receipts: {} });
    here.store.setSetting("remoteAccess", { enabled: true });
  }
  await seed(a, b, "https://b.demo.ts.net");
  await seed(b, a, "https://a.demo.ts.net");
  const [x, y] = [a, b].map(({ backend, store }) => {
    backend.desktops.shutdown();
    const desktops = new Desktops(backend, store);
    Object.assign(backend, { desktops });
    return desktops;
  });
  x.transport = (_, channel, auth, body) => y.receive(channel, auth, channel === "hello" ? {} : body);
  y.transport = (_, channel, auth, body) => x.receive(channel, auth, channel === "hello" ? {} : body);
  await x.poll();
  await y.poll();
  return { x, y };
}
