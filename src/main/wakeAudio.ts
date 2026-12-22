import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

type Run = (file: string, args: string[], options: { signal: AbortSignal; timeout: number; killSignal?: "SIGKILL"; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string } | void>;

/** The tones as a WAV file, and where to put the speech, in a folder that goes when the alarm stops. */
function alarmFiles(signal: AbortSignal, speechName: string): { tones: string; speech: string } {
  const dir = mkdtempSync(join(tmpdir(), "nimis-wake-"));
  signal.addEventListener("abort", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      console.warn("Could not clean up alarm files", error);
    }
  }, { once: true });
  const tones = join(dir, "tones.wav");
  writeFileSync(tones, wavBytes(alarmTones(), RATE));
  return { tones, speech: join(dir, speechName) };
}

/** Only fixed phrases reach say. Render to a file so speech uses the same gain as the tones.
 * Synthesis runs during a burst and never holds up the next one. */
export function macAlarmAudio(signal: AbortSignal, run: Run): AlarmAudio {
  const { tones, speech } = alarmFiles(signal, "speech.aiff");
  return {
    async prepare(phrase: string) {
      await run("/usr/bin/say", ["-o", speech, phrase], { signal, timeout: 3000 });
    },
    async play(kind: "tones" | "speech", gain: number) {
      await run("/usr/bin/afplay", ["-v", String(gain), kind === "tones" ? tones : speech], { signal, timeout: 6000 });
    },
  };
}

/** What plays a WAV file on Linux, the likeliest to work first. */
const LINUX_PLAYERS: [file: string, args: (gain: number, file: string) => string[]][] = [
  // Works with PulseAudio and with PipeWire standing in for it. Its volume is the cube root of the gain.
  ["paplay", (gain, file) => [`--volume=${Math.round(Math.cbrt(gain) * 65536)}`, file]],
  ["pw-play", (gain, file) => [`--volume=${gain}`, file]],
  // Reaches the sound card without a sound server. It has no volume, so it starts at full.
  ["aplay", (_gain, file) => ["-q", file]],
];

/** `speak` returns the phrase as a WAV file, or rejects without a voice, which leaves the tones alone. */
export function linuxAlarmAudio(signal: AbortSignal, run: Run, speak: (phrase: string) => Promise<Uint8Array>): AlarmAudio {
  const { tones, speech } = alarmFiles(signal, "speech.wav");
  const players = [...LINUX_PLAYERS];
  // Asked to stop, paplay and pactl exit as if they had finished, so a hung one is killed instead.
  // Where decimals take a comma, pw-play would read a volume of 0.25 as 0.
  const options = (timeout: number) => ({ signal, timeout, killSignal: "SIGKILL" as const, env: { ...process.env, LC_ALL: "C" } });
  return {
    async prepare(phrase: string) {
      writeFileSync(speech, await speak(phrase));
    },
    async play(kind: "tones" | "speech", gain: number) {
      // Without a real output (a monitor with the speakers went to sleep), sound servers play to a
      // dummy one and every player succeeds in silence.
      const output = await run("pactl", ["get-default-sink"], options(1000)).catch(() => {});
      if (output?.stdout.trim() === "auto_null") throw new Error("No sound output.");
      for (const player of [...players]) {
        signal.throwIfAborted();
        const [file, args] = player;
        try {
          await run(file, args(gain, kind === "tones" ? tones : speech), options(6000));
          return;
        } catch (error) {
          // One that hangs goes last, so it doesn't hold up every burst.
          if ((error as { killed?: boolean }).killed) players.push(...players.splice(players.indexOf(player), 1));
        }
      }
      throw new Error("Nothing could play the alarm.");
    },
  };
}
