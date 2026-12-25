import { type AlarmAudio, repeatAlarm } from "./wakeAudio";

// Keep private messages, project names, paths and arbitrary agent text out of speech.
export const WAKE_REASONS = [
  "Your requested work is complete.",
  "All requested tasks are finished.",
  "The build passed.",
  "All builds passed.",
  "The tests passed.",
  "The reviews are complete.",
  "The changes have merged.",
  "Your attention is needed.",
  "It is time to wake up.",
] as const;

export interface WakeRequest {
  requestId: string;
  thread: string;
  message: string;
  spokenReason?: typeof WAKE_REASONS[number];
}

export type WakeResult = "started" | "joined" | "duplicate" | "acknowledged" | "audio failed, retrying" | "alarm unavailable";

export interface WakePanel {
  update(requests: WakeRequest[], audioFailed: boolean): void;
  close(): void;
}

interface WakeHost {
  open(stop: () => void, failed: () => void, signal: AbortSignal, test: boolean): Promise<WakePanel>;
  audio(signal: AbortSignal): AlarmAudio;
  /** The user stopped a real alarm, so they're up. Not when Nimis stops one as it quits. */
  acknowledged?(): void;
}

interface Session {
  test: boolean;
  requests: WakeRequest[];
  refresh(): void;
  stop(): void;
  ready: Promise<WakeResult>;
  result: WakeResult;
  done: Promise<void>;
}

/** One sound loop and one acknowledgement. Tests never join, suppress or dismiss a real alarm. */
export class WakeAlarm {
  private seen = new Set<string>();
  private active?: Session;

  constructor(private host: WakeHost) {}

  stop(): void {
    this.active?.stop();
  }

  stopTest(): void {
    if (this.active?.test) this.active.stop();
  }

  async test(): Promise<void> {
    if (this.active) throw new Error("An alarm is already active.");
    const session = this.start({ requestId: "", thread: "Alarm test", message: "Local test only. Stops automatically after 35 seconds." }, true);
    const result = await session.ready;
    if (result === "alarm unavailable") throw new Error("Couldn't open the alarm test.");
    await session.done;
  }

  async ring(request: WakeRequest, accepted?: () => void): Promise<WakeResult> {
    if (this.seen.has(request.requestId)) return "duplicate";
    this.seen.add(request.requestId);
    // The backend starts the phone backup here, before window loading or audio playback.
    accepted?.();
    this.stopTest();
    if (this.active) {
      const current = this.active;
      current.requests.push(request);
      current.refresh();
      await current.ready;
      return current.result === "started" ? "joined" : current.result;
    }
    return this.start(request, false).ready;
  }

  private start(request: WakeRequest, test: boolean): Session {
    const requests = [request];
    const controller = new AbortController();
    const { signal } = controller;
    let panel: WakePanel | undefined;
    let resolve!: (result: WakeResult) => void;
    let ended!: () => void;
    const ready = new Promise<WakeResult>((done) => { resolve = done; });
    const done = new Promise<void>((finish) => { ended = finish; });
    const finish = (result: WakeResult) => {
      if (signal.aborted) return;
      this.active = undefined;
      clearTimeout(openTimeout);
      clearTimeout(limit);
      controller.abort();
      session.result = result;
      resolve(result);
      ended();
      panel?.close();
    };
    const stop = () => finish("acknowledged");
    const failed = () => finish("alarm unavailable");
    const refresh = () => {
      try {
        panel?.update(requests, session.result === "audio failed, retrying");
      } catch {
        failed();
      }
    };
    const session: Session = { test, requests, refresh, stop, ready, done, result: "started" };
    this.active = session;
    const limit = test ? setTimeout(stop, 35000) : undefined;
    const openTimeout = setTimeout(failed, 10000);
    const acknowledge = () => {
      if (!signal.aborted && !test) this.host.acknowledged?.();
      stop();
    };
    void this.host.open(acknowledge, failed, signal, test).then((opened) => {
      panel = opened;
      if (signal.aborted) return panel.close();
      clearTimeout(openTimeout);
      refresh();
      if (signal.aborted) return;
      const reason = request.spokenReason;
      const phrase = reason && WAKE_REASONS.includes(reason) ? reason : "It is time to wake up.";
      repeatAlarm(this.host.audio(signal), signal, test ? "This is a test of your wake up alarm." : phrase, (error) => {
        const result = error ? "audio failed, retrying" : "started";
        if (result !== session.result) {
          session.result = result;
          refresh();
        }
        resolve(session.result);
      });
    }).catch(failed);
    return session;
  }
}
