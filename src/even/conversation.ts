import type { Templates } from "./storage";
import { rms, VoiceActivity } from "../shared/voiceActivity";
import { distance, MAX_TEACHING_FLOOR, phrase, type Phrase } from "./phrase";

// Separate thresholds: a false wake exposes nearby speech. A false stop
// only asks the wearer to wake the plugin again.
export const WAKE_DISTANCE = 0.105;
export const STOP_DISTANCE = 0.16;
export const LISTENING = "Listening  /  Tap for Off";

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
  private protection: "local" | "stop" | null = null;
  private pauseLevel = 0;
  private quietNeeded = 0;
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
    this.protection = null;
    this.pauseLevel = this.quietNeeded = this.teachingSamples = 0;
    this.busy = this.stopping = this.duringAnswer = this.listening = false;
  }

  wait(note = "") {
    this.reset();
    const instruction = !this.wake ? 'Teach 1/2: say "Hey Nimis"' : !this.stop ? 'Teach 2/2: say "Stop listening"' : 'Say "Hey Nimis" and pause';
    this.draw(`Waiting  /  Tap for Off\n${instruction}\n${note || "Phone only"}`);
  }

  feed(pcm: Float32Array, display: "local" | "pending" | "ready") {
    if (this.quietNeeded > 0) {
      const level = rms(pcm);
      if (level > MAX_TEACHING_FLOOR) {
        this.pauseLevel = 0;
        this.quietNeeded = 8000;
        return;
      }
      this.pauseLevel = Math.max(this.pauseLevel, level);
      this.quietNeeded -= pcm.length;
      if (this.quietNeeded <= 0) {
        // Otherwise the same steady level can immediately start another utterance.
        this.activity.reset(this.pauseLevel);
        this.wait("Ready. Say the phrase now.");
      }
      return;
    }
    // Keep an entire utterance under its original restriction. Only quiet
    // pre-roll may be discarded when the display catches up mid-frame.
    if (display === "local") this.protection = "local";
    else if (this.busy || display === "pending") this.protection ??= "stop";
    else if (this.protection && !this.activity.detectingSpeech) {
      this.activity.reset();
      this.protection = null;
    }
    for (const event of this.activity.push(pcm)) {
      if (event.type === "start") this.duringAnswer = !!this.protection || this.busy;
      if (event.type === "discard" && !this.stop) return this.wait("Too short. Repeat in quiet.");
      if (event.type !== "end") continue;
      const detected = phrase(event.pcm, !this.stop);
      if (!this.wake || !this.stop) {
        if (typeof detected === "string") return this.wait(detected);
        if (!this.wake) this.wake = detected;
        else if (distance(this.wake, detected) < STOP_DISTANCE) return this.wait("Too similar. Repeat stop.");
        else {
          this.stop = detected;
          this.learned?.({ wake: this.wake, stop: this.stop });
        }
        return this.wait();
      }
      const sample = typeof detected === "string" ? null : detected;
      if (!this.listening) {
        if (sample && distance(this.wake, sample) < WAKE_DISTANCE) {
          // The detector dropped the wake on end, but may already have the
          // next onset in this same packet. Keep that speech local too.
          this.protection = "local";
          this.listening = true;
          this.draw(LISTENING + '\nAsk, then pause\nSay "Stop listening" to wait');
          return;
        }
        continue;
      }
      if (sample && distance(this.stop, sample) < STOP_DISTANCE) return this.wait("Stopped");
      if (this.protection === "local") return this.wait("Too early. Wake again and wait for Listening.");
      if (event.pcm.length >= 20 * 16_000) return this.wait("Too long. Try a short question.");
      if (this.stopping) return this.wait("Paused. Check Nimis before retrying.");
      void this.send(event.pcm, this.duringAnswer, this.session.signal);
    }
    // The adaptive speech threshold can rise above the wearer's voice
    // in sustained background noise, without ever detecting speech.
    if (this.stop) return;
    this.teachingSamples = this.activity.speaking || rms(pcm) > MAX_TEACHING_FLOOR ? this.teachingSamples + pcm.length : 0;
    if (this.teachingSamples > 48_000) {
      this.reset();
      this.quietNeeded = 8000;
      this.draw("Waiting  /  Tap for Off\nNo clear pause. Stop speaking or move somewhere quieter. Wait for Ready.");
    }
  }

  private async send(pcm: Float32Array, stopOnly: boolean, signal: AbortSignal) {
    if (stopOnly) this.stopping = true;
    else {
      // The next onset can share the last packet of this question, even
      // when the reply arrives before the next packet.
      this.protection = "stop";
      this.busy = true;
      this.draw(LISTENING + '\nAsking...\nSay "Stop listening" to wait');
    }
    const result = await this.ask(pcm, stopOnly, signal);
    if (signal.aborted) return;
    if (stopOnly) this.stopping = false;
    else this.busy = false;
    if ("error" in result) return this.wait(stopOnly ? "Stop check failed. Check Nimis before retrying." : result.error);
    if ("stop" in result) return this.wait("Stopped");
    if (!stopOnly) this.draw(LISTENING + "\n" + ("reply" in result ? result.reply : "Please repeat"));
  }
}
