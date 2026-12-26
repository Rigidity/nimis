import type { Templates } from "./storage";
import { VoiceActivity } from "../shared/voiceActivity";
import { distance, phrase, type Phrase } from "./phrase";

// Separate thresholds: a false wake exposes nearby speech. A false stop
// only asks the wearer to wake the plugin again.
export const WAKE_DISTANCE = 0.105;
export const STOP_DISTANCE = 0.16;

export type Result = { reply: string } | { stop: true } | { ignored: true } | { error: string };
export type Ask = (pcm: Float32Array, stopOnly: boolean, signal: AbortSignal) => Promise<Result>;

export class Conversation {
  private wake: Phrase | null = null;
  private stop: Phrase | null = null;
  private activity = new VoiceActivity({ endSilenceMs: 500, minLevel: 0.006, maxUtteranceMs: 20_000 });
  private session = new AbortController();
  private busy = false;
  private stopping = false;
  private duringAnswer = false;
  private protectedSamples = 0;
  private teachingSamples = 0;
  listening = false;

  constructor(private ask: Ask, private draw: (text: string) => void, templates?: Templates,
    private learned?: (templates: Templates) => void) {
    this.wake = templates?.wake ?? null;
    this.stop = templates?.stop ?? null;
  }

  reset() {
    this.session.abort();
    this.session = new AbortController();
    this.activity.reset();
    this.protectedSamples = this.teachingSamples = 0;
    this.busy = this.stopping = this.duringAnswer = this.listening = false;
  }

  wait(note = "") {
    this.reset();
    const instruction = !this.wake ? 'Teach 1/2: say "Hey Nimis"' : !this.stop ? 'Teach 2/2: say "Stop listening"' : 'Say "Hey Nimis" and pause';
    this.draw(`Waiting  /  Tap for Off\n${instruction}\n${note || "Phone only"}`);
  }

  feed(pcm: Float32Array, displayPending: boolean) {
    // VoiceActivity includes 400 ms of pre-roll. Speech that started while
    // Asking was visible stays stop-only even if the answer appears mid-word.
    const restricted = this.busy || displayPending;
    if (restricted) this.protectedSamples = 6400;
    const stopOnly = restricted || this.protectedSamples > 0;
    if (!restricted) this.protectedSamples = Math.max(0, this.protectedSamples - pcm.length);
    for (const event of this.activity.push(pcm)) {
      if (event.type === "start") this.duringAnswer = stopOnly || this.busy;
      if (event.type === "discard" && !this.stop) return this.wait("Too short. Repeat in quiet.");
      if (event.type !== "end") continue;
      const sample = phrase(event.pcm, !this.stop);
      if (!this.wake || !this.stop) {
        if (!sample) return this.wait("Poor sample. Pause music and repeat.");
        if (!this.wake) this.wake = sample;
        else if (distance(this.wake, sample) < STOP_DISTANCE) return this.wait("Too similar. Repeat stop.");
        else {
          this.stop = sample;
          this.learned?.({ wake: this.wake, stop: this.stop });
        }
        return this.wait();
      }
      if (!this.listening) {
        if (sample && distance(this.wake, sample) < WAKE_DISTANCE) {
          this.reset(); // Drop the wake phrase, pre-roll and any remaining frames in this packet.
          this.listening = true;
          this.draw('Listening  /  Tap for Off\nAsk, then pause\nSay "Stop listening" to wait');
          return;
        }
        continue;
      }
      if (sample && distance(this.stop, sample) < STOP_DISTANCE) return this.wait("Stopped");
      if (event.pcm.length >= 20 * 16_000) return this.wait("Too long. Try a short question.");
      if (this.stopping) return this.wait("Paused. Try again.");
      void this.send(event.pcm, this.duringAnswer, this.session.signal);
    }
    if (!this.stop && this.activity.speaking && (this.teachingSamples += pcm.length) > 48_000) {
      this.wait("Too noisy. Pause music and repeat.");
    }
  }

  private async send(pcm: Float32Array, stopOnly: boolean, signal: AbortSignal) {
    if (stopOnly) this.stopping = true;
    else {
      this.busy = true;
      this.draw('Listening  /  Tap for Off\nAsking...\nSay "Stop listening" to wait');
    }
    const result = await this.ask(pcm, stopOnly, signal);
    if (signal.aborted) return;
    if (stopOnly) this.stopping = false;
    else this.busy = false;
    if ("error" in result) return this.wait(result.error);
    if ("stop" in result) return this.wait("Stopped");
    if (!stopOnly) this.draw("Listening  /  Tap for Off\n" + ("reply" in result ? result.reply : "Please repeat"));
  }
}
