import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { wavBytes } from "@shared/pcm";

export const RATE = 24000;

/** Six alternating notes. Fade the edges to avoid clicks and leave headroom even at unity gain. */
export function alarmTones(): Float32Array {
  const beat = Math.round(RATE * 0.36);
  const length = Math.round(RATE * 0.29);
  const samples = new Float32Array(6 * beat);
  for (let n = 0; n < 6; n++) {
    const hz = n % 2 ? 880 : 660;
    for (let i = 0; i < length; i++) {
      const envelope = Math.min(1, i / (RATE * 0.015), (length - i) / (RATE * 0.04));
      const phase = 2 * Math.PI * hz * i / RATE;
      samples[n * beat + i] = envelope * (0.70 * Math.sin(phase) + 0.14 * Math.sin(2 * phase));
    }
  }
  return samples;
}

export function alarmGain(elapsedMs: number): number {
  return Math.min(1, 0.25 + 0.75 * elapsedMs / 30000);
}

export interface AlarmAudio {
  prepare(phrase: string): Promise<void>;
  play(kind: "tones" | "speech", gain: number): Promise<void>;
}

/** Never mix players. If synthesis stalls, continue with tones. If speech playback fails,
 * skip it thereafter. Both processes and the delay between bursts share one stop signal. */
export function repeatAlarm(audio: AlarmAudio, signal: AbortSignal, phrase: string, status: (failed: boolean) => void): void {
  const start = performance.now();
  const gain = () => alarmGain(performance.now() - start);
  let speechReady = false;
  void audio.prepare(phrase).then(() => { speechReady = true; }).catch(() => {});
  let bursts = 0;
  let timer: NodeJS.Timeout | undefined;
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  const repeat = async () => {
    let failed = false;
    try {
      await audio.play("tones", gain());
    } catch {
      failed = true;
    }
    if (signal.aborted) return;
    status(failed);
    if (signal.aborted) return;
    if (speechReady && bursts++ % 3 === 0) {
      try {
        await audio.play("speech", gain());
      } catch {
        speechReady = false;
      }
    }
    if (!signal.aborted) timer = setTimeout(repeat, failed ? 1500 : 180);
  };
  void repeat();
}

type Run = (file: string, args: string[], options: { signal: AbortSignal; timeout: number }) => Promise<unknown>;

/** Only fixed phrases reach say. Render to a file so speech uses the same gain as the tones.
 * Synthesis runs during a burst and never holds up the next one. */
export function macAlarmAudio(signal: AbortSignal, run: Run = promisify(execFile)): AlarmAudio {
  const dir = mkdtempSync(join(tmpdir(), "nimis-wake-"));
  const tones = join(dir, "tones.wav");
  const speech = join(dir, "speech.aiff");
  signal.addEventListener("abort", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      console.warn("Could not clean up alarm files", error);
    }
  }, { once: true });
  writeFileSync(tones, wavBytes(alarmTones(), RATE));
  return {
    async prepare(phrase: string) {
      await run("/usr/bin/say", ["-o", speech, phrase], { signal, timeout: 3000 });
    },
    async play(kind: "tones" | "speech", gain: number) {
      await run("/usr/bin/afplay", ["-v", String(gain), kind === "tones" ? tones : speech], { signal, timeout: 6000 });
    },
  };
}
