export interface WakeRequest {
  requestId: string;
  thread: string;
  message: string;
}

export type WakeResult = "started" | "joined" | "duplicate" | "acknowledged" | "audio failed, retrying" | "alarm unavailable";

export interface WakePanel {
  update(requests: WakeRequest[], audioFailed: boolean): void;
  close(): void;
}

interface WakeHost {
  open(stop: () => void, failed: () => void, signal: AbortSignal): Promise<WakePanel>;
  play(volume: number, signal: AbortSignal): Promise<void>;
}

/** One sound loop and one acknowledgement for all outstanding requests, owned by Electron's
 * main process so closing the workspace or restarting the backend doesn't interrupt it. */
export class WakeAlarm {
  private seen = new Set<string>();
  private active?: { requests: WakeRequest[]; refresh(): void; stop(): void; ready: Promise<WakeResult> };

  constructor(private host: WakeHost) {}

  stop(): void {
    this.active?.stop();
  }

  async ring(request: WakeRequest): Promise<WakeResult> {
    if (this.seen.has(request.requestId)) return "duplicate";
    this.seen.add(request.requestId);
    if (this.active) {
      const current = this.active;
      current.requests.push(request);
      current.refresh();
      const result = await current.ready;
      return result === "started" ? "joined" : result;
    }

    const requests = [request];
    const controller = new AbortController();
    const { signal } = controller;
    let panel: WakePanel | undefined;
    let timer: NodeJS.Timeout | undefined;
    let audioFailed = false;
    const refresh = () => {
      try {
        panel?.update(requests, audioFailed);
      } catch {
        failed();
      }
    };
    let resolve!: (result: WakeResult) => void;
    const ready = new Promise<WakeResult>((done) => { resolve = done; });
    const finish = (result: WakeResult) => {
      if (signal.aborted) return;
      this.active = undefined;
      clearTimeout(timer);
      controller.abort();
      resolve(result);
      panel?.close();
    };
    const stop = () => finish("acknowledged");
    const failed = () => finish("alarm unavailable");
    this.active = { requests, refresh, stop, ready };

    let volume = 0.06;
    const chime = async () => {
      try {
        await this.host.play(volume, signal);
        audioFailed = false;
        volume = Math.min(0.45, volume + 0.03);
      } catch {
        audioFailed = true;
      }
      if (signal.aborted) return;
      refresh();
      if (signal.aborted) return;
      resolve(audioFailed ? "audio failed, retrying" : "started");
      timer = setTimeout(chime, 4000);
    };
    // Never play without a working stop control.
    timer = setTimeout(failed, 10000);
    void this.host.open(stop, failed, signal).then((opened) => {
      panel = opened;
      if (signal.aborted) panel.close();
      else {
        clearTimeout(timer);
        refresh();
        if (!signal.aborted) void chime();
      }
    }).catch(failed);
    return ready;
  }
}
