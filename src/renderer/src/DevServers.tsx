// The ports a thread's commands are listening on (see Thread.listeningPorts), in its header: one
// click opens one in the thread's browser panel.

import { Globe } from "lucide-react";
import { viaHttp } from "./httpBridge";

/**
 * Whether this window can show the Mac's localhost: the desktop app, or the browser sandbox on the
 * Mac itself. A phone (or another computer) over remote access can't, and the browser panel there
 * only says the page shows on the Mac.
 */
export function localPortsReachable(http: boolean, hostname: string): boolean {
  return !http || ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/** How many chips the header shows; the rest are summed up, so a thread with many listeners doesn't crowd it. */
export const SHOWN_PORTS = 2;

/** `machine` is the linked computer they're on, whose localhost this one can't show. */
export function DevServerChips({ ports, machine, onOpen }: { ports: number[] | undefined; machine?: string; onOpen: (url: string) => void }) {
  if (!ports?.length) return null;
  const reachable = !machine && localPortsReachable(viaHttp(), location.hostname);
  const rest = ports.slice(SHOWN_PORTS);
  const chips = ports.slice(0, SHOWN_PORTS).map((port) =>
    reachable ? (
      <button
        key={port}
        className="no-drag flex items-center gap-1.5 font-mono hover:text-foreground"
        title={`A command in this thread is listening on port ${port}. Click to open it in the thread’s browser.`}
        onClick={() => onOpen(`http://localhost:${port}/`)}
      >
        <Globe />
        localhost:{port}
      </button>
    ) : (
      <span key={port} className="flex items-center gap-1.5 font-mono" title={`A command in this thread is listening on port ${port} on ${machine ?? "the computer running Nimis"}. Open it there.`}>
        <Globe />
        localhost:{port} <span className="font-sans">(on {machine ?? "the computer"})</span>
      </span>
    ),
  );
  return (
    <>
      {chips}
      {rest.length > 0 && <span title={`Also listening: ${rest.map((port) => `localhost:${port}`).join(", ")}. Type one in the browser’s address bar to open it.`}>+{rest.length}</span>}
    </>
  );
}
