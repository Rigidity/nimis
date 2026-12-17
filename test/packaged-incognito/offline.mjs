// Loaded first in both Node processes. Chromium requests are handled in driver.mjs.
import { Socket } from "node:net";
import { Socket as Datagram } from "node:dgram";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function blocked() {
  writeFileSync(join(process.env.NIMIS_SMOKE_DIR, "network-attempt"), "");
  throw Error("Unexpected network access in the offline fixture");
}
Socket.prototype.connect = blocked;
Datagram.prototype.send = blocked;
globalThis.fetch = blocked;
