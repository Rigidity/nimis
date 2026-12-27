// macOS only. Synthetic files in a disposable directory, no microphone or playback.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VoiceActivity } from "../src/shared/voiceActivity";
import { distance, phrase } from "../src/even/phrase";
import { STOP_DISTANCE, WAKE_DISTANCE } from "../src/even/conversation";

const dir = mkdtempSync(join(tmpdir(), "nimis-speech-"));
const file = join(dir, "test.wav");
function synth(voice: string, text: string, speed = 170, teaching = false) {
  execFileSync("/usr/bin/say", ["-v", voice, "-r", String(speed), "--file-format=WAVE", "--data-format=LEI16@16000", "-o", file, text]);
  const wav = readFileSync(file);
  const start = wav.indexOf("data") + 8;
  if (start < 8) throw new Error("Missing samples");
  const samples = new Float32Array(wav.readUInt32LE(start - 4) / 2 + 16000);
  for (let i = 0; i < samples.length - 16000; i++) samples[i] = wav.readInt16LE(start + 2 * i) / 32768;
  const events = new VoiceActivity({endSilenceMs:500, minLevel:0.006}).push(samples);
  const end = events.filter(e => e.type === "end");
  const sample = end.length === 1 ? phrase(end[0].pcm, teaching) : null;
  return typeof sample === "string" ? null : sample;
}

try {
  const negatives = ["hey", "hey Nina", "hey Dennis", "hey Nimbus", "hey Siri", "hey Even", "did you miss", "hey mister", "the name is", "my name is", "any news", "he knows", "thank you", "where are my keys", "time for dinner", "turn it off", "please keep going", "shall we go", "yes please", "nice weather", "just a second", "good morning", "what time is it", "I'll see you later", "the meeting starts at nine", "I think we should go to the store", "leave the package by the door", "stop listening"];
  let wakes = 0, stops = 0, positives = 0, falseWakes = 0, background = 0;
  for (const voice of ["Samantha", "Daniel", "Karen", "Moira", "Aman", "Fred"]) {
    const wake = synth(voice, "Hey Nimis", 170, true);
    const stop = synth(voice, "stop listening", 170, true);
    if (!wake || !stop) throw new Error("Couldn't teach " + voice);
    const rates = [135, 150, 160, 180, 195, 210];
    if (distance(wake, stop) < STOP_DISTANCE) throw new Error("Indistinct training for " + voice);
    for (const rate of rates) {
      positives++;
      const again = synth(voice, "Hey Nimis", rate);
      const done = synth(voice, "stop listening", rate);
      if (again && distance(again, wake) < WAKE_DISTANCE) wakes++;
      if (done && distance(done, stop) < STOP_DISTANCE) stops++;
    }
    for (const words of negatives) {
      const sample = synth(voice, words);
      background++;
      if (sample && distance(sample, wake) < WAKE_DISTANCE) {
        console.log("False wake", voice, words);
        falseWakes++;
      }
    }
  }
  console.log({ positives, wakeMisses: positives - wakes, stopMisses: positives - stops, background, falseWakes });
} finally {
  rmSync(dir, {recursive:true, force:true});
}
