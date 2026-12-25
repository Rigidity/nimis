import { describe, expect, it, vi } from "vitest";
import { room, tone } from "../test/audio";
import { type SpeechContext, toSpeech } from "./speakable";
import type { ThreadEvent } from "./types";
import { type AudioInput, type AudioOutput, type ConversationService, type ConversationStatus, VoiceConversation } from "./voiceConversation";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A microphone the test talks into. */
class FakeInput implements AudioInput {
  onAudio: ((pcm: Float32Array) => void) | null = null;
  onLost: ((reason: string) => void) | null = null;
  stopped = 0;
  fail: Error | null = null;
  async start(onAudio: (pcm: Float32Array) => void, onLost: (reason: string) => void) {
    if (this.fail) throw this.fail;
    this.onAudio = onAudio;
    this.onLost = onLost;
  }
  stop() {
    this.stopped++;
    this.onAudio = null;
  }
  /** Says something: a second of quiet, `seconds` of speech, then enough quiet to end it. */
  talk(seconds = 0.6, amplitude = 0.15) {
    for (const audio of [room(1), tone(seconds, amplitude), room(1)]) for (let i = 0; i < audio.length; i += 1024) this.onAudio?.(audio.subarray(i, i + 1024));
  }
  /** `seconds` of quiet. */
  quiet(seconds = 1) {
    const audio = room(seconds);
    for (let i = 0; i < audio.length; i += 1024) this.onAudio?.(audio.subarray(i, i + 1024));
  }
  /** The start of a click, loud enough to start an utterance but, once quiet follows, too short to be speech. */
  click() {
    const audio = tone(0.12, 0.3);
    for (let i = 0; i < audio.length; i += 1024) this.onAudio?.(audio.subarray(i, i + 1024));
  }
  /** Starts talking, without stopping. */
  begin(amplitude = 0.15) {
    for (const audio of [room(1), tone(0.5, amplitude)]) for (let i = 0; i < audio.length; i += 1024) this.onAudio?.(audio.subarray(i, i + 1024));
  }
}

/** Speakers whose playing the test ends. */
class FakeOutput implements AudioOutput {
  played: string[] = [];
  stops = 0;
  private finishing: (() => void) | null = null;
  play(wav: string) {
    this.played.push(wav);
    return new Promise<void>((resolve) => (this.finishing = resolve));
  }
  stop() {
    this.stops++;
    this.finish();
  }
  finish() {
    const f = this.finishing;
    this.finishing = null;
    f?.();
  }
  get busy() {
    return this.finishing !== null;
  }
}

function setup(overrides: Partial<ConversationService> = {}, speaks = true, speechContext?: () => SpeechContext, briefFirst = false, onMore = (_available: boolean) => {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  const sent: string[] = [];
  const spoken: { text: string; reading: string }[] = [];
  const statuses: ConversationStatus[] = [];
  const errors: { err: unknown; ended: boolean }[] = [];
  const service: ConversationService = {
    prepare: async () => {},
    transcribe: async () => "Hello there.",
    send: async (text) => void sent.push(text),
    ...(speaks
      ? {
          speak: async (text: string, reading: string) => {
            spoken.push({ text, reading });
            return `wav:${text}`;
          },
        }
      : {}),
    ...overrides,
  };
  const conversation = new VoiceConversation({
    onMore,
    briefFirst,
    input,
    output,
    service,
    onStatus: (s) => statuses.push(s),
    onError: (err, ended) => errors.push({ err, ended }),
    ...(speechContext ? { speechContext } : {}),
  });
  return { conversation, input, output, sent, spoken, statuses, errors };
}

const user = (text = "Hello there."): ThreadEvent => ({ kind: "user", text });
const reply = (text: string, agent?: string): ThreadEvent => ({ kind: "reply", blocks: [{ type: "text", text }], ...(agent ? { agent } : {}) });
const replyOf = (blocks: string[]): ThreadEvent => ({ kind: "reply", blocks: blocks.map((text) => ({ type: "text" as const, text })) });
const turnEnd: ThreadEvent = { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null };

describe("VoiceConversation", () => {
  it("listens, sends what's heard, and goes from thinking to speaking the reply and back to listening", async () => {
    const { conversation, input, output, sent, spoken, statuses } = setup();
    await conversation.start();
    expect(conversation.status).toBe("listening");
    input.talk();
    await flush();
    expect(sent).toEqual(["Hello there."]);
    expect(statuses).toEqual(["starting", "listening", "hearing", "transcribing", "thinking"]);
    conversation.setBusy(true);
    conversation.onEvent(user());
    conversation.onEvent(reply("Sure. Here it is."));
    await flush();
    expect(conversation.status).toBe("speaking");
    expect(spoken.map((s) => s.text)).toEqual(["Sure.", "Here it is."]);
    output.finish();
    await flush();
    output.finish();
    await flush();
    expect(output.played).toEqual(["wav:Sure.", "wav:Here it is."]);
    expect(conversation.status).toBe("thinking");
    conversation.onEvent(turnEnd);
    conversation.setBusy(false);
    expect(conversation.status).toBe("listening");
  });

  it("speaks a streaming reply's finished sentences before it's done, and the rest once it arrives, each once", async () => {
    const { conversation, output, spoken } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.onPartial("I'll start");
    await flush();
    expect(spoken).toEqual([]);
    conversation.onPartial("I'll start a thread for that. It will");
    await flush();
    expect(spoken.map((s) => s.text)).toEqual(["I'll start a thread for that."]);
    expect(conversation.status).toBe("speaking");
    conversation.onPartial("I'll start a thread for that. It will check the build.");
    conversation.onPartial(null);
    conversation.onEvent(reply("I'll start a thread for that. It will check the build."));
    await flush();
    expect(spoken.map((s) => s.text)).toEqual(["I'll start a thread for that.", "It will check the build."]);
    // The next message in the turn starts again from its own first piece.
    conversation.onEvent(reply("Done."));
    for (let i = 0; i < 3; i++) {
      output.finish();
      await flush();
    }
    expect(output.played).toEqual(["wav:I'll start a thread for that.", "wav:It will check the build.", "wav:Done."]);
  });

  it("stops speaking when talked over, keeps quiet for the rest of that turn, and sends what was said", async () => {
    const { conversation, input, output, sent, spoken } = setup({ transcribe: async () => "Wait, stop." });
    await conversation.start();
    conversation.setBusy(true);
    conversation.onEvent(reply("One. Two. Three. Four."));
    await flush();
    expect(conversation.status).toBe("speaking");
    const reading = spoken[0]!.reading;
    input.begin();
    expect(output.stops).toBe(1);
    expect(conversation.status).toBe("hearing");
    input.talk(0.1);
    await flush();
    expect(sent).toEqual(["Wait, stop."]);
    // The rest of that turn stays unsaid...
    conversation.onPartial("Five. Six. Seven");
    conversation.onEvent(reply("Five. Six. Seven."));
    await flush();
    expect(output.played).toEqual(["wav:One."]);
    // ...until the user's message is taken up, and what answers it is said, as a new reading.
    conversation.onEvent(user("Wait, stop."));
    conversation.onEvent(reply("Stopped."));
    await flush();
    expect(output.played.at(-1)).toBe("wav:Stopped.");
    expect(spoken.at(-1)!.reading).not.toBe(reading);
  });

  it("isn't interrupted by its own voice, which is quieter than someone talking", async () => {
    const { conversation, input, output } = setup();
    await conversation.start();
    conversation.onEvent(reply("A long reply."));
    await flush();
    input.talk(1, 0.03);
    expect(output.stops).toBe(0);
    expect(conversation.status).toBe("speaking");
  });

  it("mutes immediately and stays silent across turns until speech is enabled again", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.onEvent(reply("First."));
    await flush();
    conversation.setSpeech(false);
    expect(output.stops).toBe(1);
    conversation.onEvent(turnEnd);
    conversation.onEvent(reply("Silent."));
    await flush();
    conversation.onEvent(turnEnd);
    conversation.setSpeech(true);
    conversation.onEvent(reply("Third."));
    await flush();
    expect(output.played).toEqual(["wav:First.", "wav:Third."]);
  });

  it("is quiet for the rest of the turn when interrupted by a tap, and speaks again after the turn", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.onEvent(reply("First."));
    await flush();
    conversation.interrupt();
    expect(output.stops).toBe(1);
    expect(conversation.status).toBe("thinking");
    conversation.onEvent(reply("Second."));
    conversation.onEvent(turnEnd);
    conversation.setBusy(false);
    conversation.onEvent(reply("Third."));
    await flush();
    expect(output.played).toEqual(["wav:First.", "wav:Third."]);
  });

  it("doesn't speak sub-agents' replies, or anything when replies aren't spoken", async () => {
    const quiet = setup({}, false);
    await quiet.conversation.start();
    quiet.conversation.onEvent(reply("Hello."));
    quiet.conversation.onPartial("Hello. And");
    await flush();
    expect(quiet.output.played).toEqual([]);
    expect(quiet.statuses).not.toContain("speaking");
    const { conversation, output } = setup();
    await conversation.start();
    conversation.onEvent(reply("From a sub-agent.", "Explore"));
    await flush();
    expect(output.played).toEqual([]);
  });

  it("drops what Whisper makes of silence", async () => {
    const { conversation, input, sent } = setup({ transcribe: async () => " [BLANK_AUDIO] " });
    await conversation.start();
    input.talk();
    await flush();
    expect(sent).toEqual([]);
    expect(conversation.status).toBe("listening");
  });

  it("transcribes utterances one at a time, in order, and sends those heard back to back as one message", async () => {
    const pending: ((text: string) => void)[] = [];
    const transcribe = vi.fn(() => new Promise<string>((resolve) => pending.push(resolve)));
    const { conversation, input, sent } = setup({ transcribe });
    await conversation.start();
    input.talk();
    input.talk();
    await flush();
    expect(transcribe).toHaveBeenCalledTimes(1);
    pending[0]!("First");
    await flush();
    pending[1]!("Second");
    await flush();
    expect(sent).toEqual(["First Second"]);
  });

  it("carries on without speaking when speaking fails", async () => {
    const { conversation, output, errors } = setup({ speak: async () => Promise.reject(new Error("Kokoro failed")) });
    await conversation.start();
    conversation.onEvent(reply("Hello."));
    await flush();
    expect(errors).toEqual([{ err: new Error("Kokoro failed"), ended: false }]);
    expect(conversation.status).toBe("listening");
    conversation.onEvent(reply("Again."));
    await flush();
    expect(output.played).toEqual([]);
  });

  it("ends when the speech model or microphone can't be used, or the microphone goes away", async () => {
    const noModel = setup({ prepare: () => Promise.reject(new Error("Install whisper.cpp")) });
    await noModel.conversation.start();
    expect(noModel.conversation.status).toBe("off");
    expect(noModel.errors).toEqual([{ err: new Error("Install whisper.cpp"), ended: true }]);

    const noMic = setup();
    noMic.input.fail = new Error("Not allowed");
    await noMic.conversation.start();
    expect(noMic.conversation.status).toBe("off");
    expect(noMic.errors[0]!.ended).toBe(true);

    const lost = setup();
    await lost.conversation.start();
    lost.input.onLost!("The microphone stopped.");
    expect(lost.conversation.status).toBe("off");
    expect(lost.input.stopped).toBe(1);
    expect(lost.errors).toEqual([{ err: new Error("The microphone stopped."), ended: true }]);
  });

  it("ends a transcription failure's conversation and reports a failed send without ending", async () => {
    const failing = setup({ transcribe: () => Promise.reject(new Error("whisper-server stopped")) });
    await failing.conversation.start();
    failing.input.talk();
    await flush();
    expect(failing.conversation.status).toBe("off");
    expect(failing.errors[0]!.ended).toBe(true);

    const unsent = setup({ send: () => Promise.reject(new Error("Offline")) });
    await unsent.conversation.start();
    unsent.input.talk();
    await flush();
    expect(unsent.conversation.status).toBe("listening");
    expect(unsent.errors).toEqual([{ err: new Error("Offline"), ended: false }]);
  });

  it("stops everything when stopped, ignoring what was under way", async () => {
    let finishTranscribe!: (text: string) => void;
    const { conversation, input, output, sent } = setup({ transcribe: () => new Promise((resolve) => (finishTranscribe = resolve)) });
    await conversation.start();
    conversation.onEvent(reply("Speaking."));
    await flush();
    input.talk();
    conversation.stop();
    expect(conversation.status).toBe("off");
    expect(input.stopped).toBe(1);
    expect(output.busy).toBe(false);
    finishTranscribe("Too late");
    await flush();
    expect(sent).toEqual([]);
    // A reply after it isn't said.
    conversation.onEvent(reply("Later."));
    await flush();
    expect(output.played).toEqual(["wav:Speaking."]);
  });

  it("doesn't ask for the microphone when stopped while the speech model was getting ready", async () => {
    let allow!: () => void;
    const { conversation, input } = setup({ prepare: () => new Promise((resolve) => (allow = resolve)) });
    const start = vi.spyOn(input, "start");
    const started = conversation.start();
    expect(conversation.status).toBe("starting");
    conversation.stop();
    allow();
    await started;
    expect(start).not.toHaveBeenCalled();
    expect(input.stopped).toBe(1);
    expect(conversation.status).toBe("off");
  });

  it("says announcements after what's being said", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.onEvent(reply("Reply."));
    conversation.announce("The build passed.");
    for (let i = 0; i < 2; i++) {
      await flush();
      output.finish();
    }
    expect(output.played).toEqual(["wav:Reply.", "wav:The build passed."]);
  });

  it.each([
    ["one block", ["I'll start a thread for that. It will check the build, then report back."]],
    ["several blocks", ["One.\n\nTwo.", "Alpha.\n\nBeta.\n\nGamma.\n\nDelta.\n\nEpsilon."]],
    ["a block without closing punctuation", ["Let me check", "Done. All good."]],
    ["markdown", ["## Summary\n\n- First **point**, done.\n- Second `point`.\n\n```ts\nconst x = 1;\n```\n\nThat's all. Thanks!", "| a | b |\n|---|---|\n| 1 | 2 |\n\nAnd a [link](https://example.com). Bye."]],
  ])("says each piece of a streamed reply once, in order (%s)", async (_name, blocks) => {
    const { conversation, output, spoken } = setup();
    await conversation.start();
    conversation.setBusy(true);
    // Streamed the way the backend sends it: each text block from its start, a character at a time.
    for (const block of blocks) {
      for (let i = 1; i <= block.length; i++) conversation.onPartial(block.slice(0, i));
    }
    conversation.onPartial(null);
    conversation.onEvent(replyOf(blocks));
    const expected = toSpeech(blocks.join("\n\n")).pieces;
    for (let i = 0; i < expected.length + 1; i++) {
      await flush();
      output.finish();
    }
    expect(spoken.map((s) => s.text)).toEqual(expected);
    expect(output.played).toEqual(expected.map((p) => `wav:${p}`));
  });

  it("speaks only a few pieces ahead of the one playing", async () => {
    const { conversation, spoken } = setup();
    await conversation.start();
    conversation.onEvent(reply("One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n\nSix."));
    await flush();
    // The one about to play, and two after it.
    expect(spoken).toHaveLength(3);
  });

  it("doesn't say what quiet hours hold, even that it needs an answer", async () => {
    for (const briefFirst of [false, true]) {
      const { conversation, spoken } = setup({}, true, undefined, briefFirst);
      await conversation.start();
      conversation.setBusy(true);
      conversation.onPartial("CI is broken. Someone should", true);
      conversation.onEvent({ ...reply("CI is broken. Someone should look."), quiet: true } as ThreadEvent);
      conversation.setBusy(true, true);
      conversation.onEvent(turnEnd);
      await flush();
      expect(spoken).toEqual([]);
      conversation.setBusy(false);
      conversation.onEvent(reply("Your tests passed."));
      conversation.setBusy(true, true);
      await flush();
      expect(spoken.map((s) => s.text)[0]).toBe("Your tests passed.");
    }
  });

  it("says only what answers the user in sleep mode", async () => {
    const { conversation, spoken } = setup();
    await conversation.start();
    const said = async () => { await flush(); return spoken.map((s) => s.text); };
    const own = (uuid: string): ThreadEvent => ({ kind: "user", text: "Hi", uuid, fromUser: true });
    const end = (...answers: string[]): ThreadEvent => ({ ...turnEnd, answers } as ThreadEvent);
    conversation.setAnswersOnly(true);
    // A worker's news starts a turn, which even stops for an answer.
    conversation.setBusy(true);
    conversation.onEvent({ kind: "user", text: "Worker done", uuid: "news", fromNimis: true });
    conversation.setBusy(true, true);
    conversation.onPartial("The worker is done. It");
    conversation.onEvent(reply("The worker is done. It passed."));
    conversation.onEvent(end("news"));
    expect(await said()).toEqual([]);
    // The user's next message can be taken before the turn it waited for is told to have ended, which names no
    // messages if the agent started it itself.
    conversation.onEvent(own("u1"));
    conversation.onEvent(turnEnd);
    conversation.onEvent(reply("Hello there."));
    expect(await said()).toEqual(["Hello there."]);
    conversation.onEvent(end("u1"));
    conversation.onEvent(reply("Another worker is done."));
    conversation.onEvent(end());
    expect(await said()).toHaveLength(1);
    // Answering its question makes the rest of the turn theirs.
    conversation.onEvent({ kind: "user-answer", uuid: "q", choices: [] });
    conversation.onEvent(reply("Then I'll merge it."));
    conversation.onEvent(end());
    conversation.onEvent(reply("Merged."));
    conversation.setAnswersOnly(false);
    conversation.onEvent(reply("All done."));
    expect((await said()).slice(1).join(" ")).toMatch(/merge it.*All done\.$/);
    expect((await said()).join(" ")).not.toMatch(/Merged/);
  });

  it("counts the turn under way as the user's in sleep mode when it starts or missed something, and what answers the dashboard", async () => {
    const { conversation, spoken } = setup();
    conversation.setAnswersOnly(true);
    conversation.setBusy(true);
    await conversation.start();
    const said = async () => { await flush(); return spoken.map((s) => s.text).join(" "); };
    conversation.onEvent(reply("One."));
    conversation.onEvent(turnEnd);
    conversation.onEvent(reply("Two."));
    expect(await said()).toBe("One.");
    conversation.onEvent({ kind: "user", text: "Yes", uuid: "d1", fromNimis: true, dashboardAnswers: [] });
    conversation.onEvent(reply("Three."));
    expect(await said()).toBe("One. Three.");
    // A restart resumes that turn under another message.
    conversation.onEvent({ kind: "resumed", uuid: "r1", covers: ["d1"] });
    conversation.onEvent({ ...turnEnd, answers: ["r1"] } as ThreadEvent);
    conversation.onEvent(reply("Later."));
    expect(await said()).toBe("One. Three.");
    // One that's sent again has a turn of its own after it.
    conversation.onEvent({ kind: "user", text: "Hi", uuid: "u2", fromUser: true });
    conversation.onEvent({ kind: "resumed", uuid: "r2", covers: [], resends: ["u2"] });
    conversation.onEvent({ ...turnEnd, answers: ["r2"] } as ThreadEvent);
    conversation.onEvent(reply("Four."));
    expect(await said()).toBe("One. Three. Four.");
    // Its end was lost with the connection, which the thread's status tells after.
    conversation.missed();
    conversation.setBusy(false);
    conversation.onEvent(reply("Five."));
    expect(await said()).toBe("One. Three. Four.");
  });

  it("speaks the reply in sleep mode to what was said as the connection dropped", async () => {
    const { conversation, input, sent, spoken } = setup();
    conversation.setAnswersOnly(true);
    await conversation.start();
    input.talk();
    await flush();
    expect(sent).toHaveLength(1);
    conversation.missed();
    conversation.setBusy(true);
    conversation.onEvent(reply("Hello."));
    await flush();
    expect(spoken.map((s) => s.text)).toEqual(["Hello."]);
  });

  it("says that the user's next message needs an answer after a reply quiet hours hold", async () => {
    const { conversation, spoken } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.onEvent({ ...reply("CI is broken."), quiet: true } as ThreadEvent);
    conversation.onEvent({ kind: "user", text: "Rerun it", uuid: "u1" });
    conversation.setBusy(true, true);
    await flush();
    expect(spoken).toHaveLength(1);
  });

  it("stays quiet after being talked over until the main turn ends, not a sub-agent's, or the turn is stopped", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.onEvent(reply("First."));
    await flush();
    conversation.interrupt();
    conversation.onEvent({ ...turnEnd, agent: "Explore" } as ThreadEvent);
    conversation.onEvent(reply("Still the same turn."));
    await flush();
    expect(output.played).toEqual(["wav:First."]);
    conversation.onEvent({ kind: "interrupted" } as ThreadEvent);
    conversation.onEvent(reply("After the stop."));
    await flush();
    expect(output.played).toEqual(["wav:First.", "wav:After the stop."]);
  });

  it("carries on with a reply, rather than saying it again, when the user's message is steered in mid-reply", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.onPartial("First sentence here. Second");
    await flush();
    output.finish();
    await flush();
    conversation.onEvent(user("And also this."));
    conversation.onEvent({ kind: "user-answer", uuid: "card", choices: [{ question: "When?", answer: "Friday" }] });
    conversation.onPartial("First sentence here. Second sentence here. Third");
    conversation.onEvent(reply("First sentence here. Second sentence here. Third sentence."));
    for (let i = 0; i < 3; i++) {
      await flush();
      output.finish();
    }
    expect(output.played).toEqual(["wav:First sentence here.", "wav:Second sentence here. Third sentence."]);
  });

  it("doesn't say what was talked over when the user's message is steered in mid-reply", async () => {
    const { conversation, input, output } = setup({ transcribe: async () => "Hang on." });
    await conversation.start();
    conversation.setBusy(true);
    const first = "The first sentence of this reply is here.";
    const middle = "The second sentence goes on for a good while longer. The third sentence also goes on for quite a while.";
    conversation.onPartial(`${first} The second`);
    await flush();
    input.begin();
    input.talk(0.1);
    await flush();
    // Written while it was talked over: not said, but not forgotten either.
    conversation.onPartial(`${first} ${middle} The fourth sentence`);
    conversation.onEvent(user("Hang on."));
    conversation.onEvent(reply(`${first} ${middle} The fourth sentence ends it.`));
    for (let i = 0; i < 3; i++) {
      await flush();
      output.finish();
    }
    expect(output.played).toEqual([`wav:${first}`, "wav:The fourth sentence ends it."]);
  });

  it("says each piece of a streaming list once, as it comes to be announced and then cut short", async () => {
    const { conversation, output, spoken } = setup();
    await conversation.start();
    const items = (n: number) => Array.from({ length: n }, (_, i) => `- Item number ${i + 1} is here.`).join("\n");
    // Three items aren't announced; the fifth makes it "Five items:", ahead of what's been said.
    conversation.onPartial(`Here goes.\n\n${items(2)}\n- Item`);
    conversation.onPartial(`Here goes.\n\n${items(4)}\n- Item`);
    conversation.onPartial(`Here goes.\n\n${items(8)}\n\nThat`);
    // The ninth cuts it to six and "And three more": the seventh and eighth have been said already.
    conversation.onEvent(reply(`Here goes.\n\n${items(9)}\n\nThat's all.`));
    for (let i = 0; i < 20; i++) {
      await flush();
      output.finish();
    }
    const said = spoken.map((s) => s.text).join(" ");
    for (let n = 1; n <= 8; n++) expect(said.split(`Item number ${n} is here.`)).toHaveLength(2);
    expect(said).not.toContain("Item number 9");
    expect(said).toMatch(/And three more, on screen\.(.*)That's all\.$/);
  });

  it("says a piece the reply repeats each time it comes, in order, however the reply streams in", async () => {
    const text = "Done.\n\nAlpha is the first part.\n\nDone.\n\nBeta is the second part.\n\nDone.\n\nGamma is the last part.";
    const expected = toSpeech(text).pieces;
    // A character at a time, and in two big chunks (the repeat arriving with new text after it).
    for (const steps of [Array.from(text, (_, i) => text.slice(0, i + 1)), [text.slice(0, 60), text]]) {
      const { conversation, output } = setup();
      await conversation.start();
      for (const partial of steps) conversation.onPartial(partial);
      conversation.onEvent(reply(text));
      for (let i = 0; i < expected.length + 2; i++) {
        await flush();
        output.finish();
      }
      expect(output.played).toEqual(expected.map((piece) => `wav:${piece}`));
    }
  });

  it("says a list's identical items once each when the list comes to be announced", async () => {
    for (const text of [
      "Here.\n\n- Fixed.\n- Fixed.\n- Fixed.\n- Fixed.\n\nAll good.",
      "Status:\n\n- Done.\n- Done.\n- Done.\n- Pending.\n- Done.\n- Done.\n- Done.\n- Done.\n- Done.\n\nThat's it.",
    ]) {
      const { conversation, output } = setup();
      await conversation.start();
      for (let i = 1; i <= text.length; i++) conversation.onPartial(text.slice(0, i));
      conversation.onEvent(reply(text));
      for (let i = 0; i < 15; i++) {
        await flush();
        output.finish();
      }
      const said = output.played.map((wav) => wav.slice(4));
      // Everything but the announcement, which came after the list's first items were said.
      const expected = toSpeech(text).pieces.filter((piece) => !/^\w+ items:$/.test(piece));
      // A list cut short may have had its seventh item said before it was cut.
      expect(said.filter((piece) => piece !== "Done.").join(" ")).toBe(expected.filter((piece) => piece !== "Done.").join(" "));
      if (text.startsWith("Here")) expect(said).toEqual(expected);
      else expect(said.indexOf("Pending.")).toBe(4);
    }
  });

  it("doesn't skip ahead to a later piece that says the same as one cut from a list", async () => {
    const items = ["Alpha goes first.", "Beta comes next.", "Gamma is third.", "Delta is fourth.", "Epsilon is fifth.", "Zeta is sixth.", "Ship it.", "Theta is eighth.", "Iota is ninth."];
    const list = (n: number) => items.slice(0, n).map((item) => `- ${item}`).join("\n");
    const after = "\n\nThere's one more thing to do.\n\nThen ship it, as before.\n\nShip it.";
    const { conversation, output } = setup();
    await conversation.start();
    // "Ship it." is said as the seventh item, then cut from the list once it has nine.
    conversation.onPartial(`Plan:\n\n${list(8)}`);
    conversation.onEvent(reply(`Plan:\n\n${list(9)}${after}`));
    for (let i = 0; i < 15; i++) {
      await flush();
      output.finish();
    }
    const said = output.played.map((wav) => wav.slice(4));
    expect(said.slice(-4)).toEqual(["And three more, on screen.", "There's one more thing to do.", "Then ship it, as before.", "Ship it."]);
  });

  it("doesn't say again queued pieces that come to read differently partway through", async () => {
    // A context that changes under the reply it was asked for, rewording two queued pieces in a row.
    let title: string | undefined;
    const { conversation, output } = setup({}, true, () => ({ prTitle: (n) => (n === 42 ? title : undefined) }));
    await conversation.start();
    const text = "Here is a status update for today.\n\nI looked at #42 this morning and it was fine.\n\nThe tests on #42 all pass now, every one.\n\nCI is green across the whole board.\n\nNext I'll merge it.";
    conversation.onPartial(text.slice(0, text.indexOf("Next") + 4));
    title = "Faster builds";
    conversation.onEvent(reply(text));
    for (let i = 0; i < 10; i++) {
      await flush();
      output.finish();
    }
    const said = output.played.map((wav) => wav.slice(4));
    expect(said.filter((piece) => piece.startsWith("CI is green"))).toHaveLength(1);
    expect(said.at(-1)).toBe("Next I'll merge it.");
    expect(said).toHaveLength(5);
  });

  it("keeps a reply's wording when a PR's title becomes known partway through it", async () => {
    let title: string | undefined;
    // As the Read aloud player's is, each context is the threads as they were when it was asked for.
    const { conversation, output } = setup({}, true, () => {
      const known = title;
      return { prTitle: (n) => (n === 42 ? known : undefined) };
    });
    await conversation.start();
    const text = "Intro sentence here.\n\nThe tests on #42 all pass now.\n\nNext I will merge it.";
    conversation.onPartial(text.slice(0, text.indexOf("Next") + 4));
    title = "Faster builds";
    conversation.onEvent(reply(text));
    for (let i = 0; i < 6; i++) {
      await flush();
      output.finish();
    }
    expect(output.played.map((wav) => wav.slice(4))).toEqual(toSpeech(text).pieces);
    // The next message is said with the title.
    conversation.onEvent(reply("Merged #42."));
    await flush();
    expect(output.played.at(-1)).toContain("Faster builds");
  });

  it("doesn't say bold's markers while it's open, or the piece again once it's closed", async () => {
    const text =
      "**Heads up: this first sentence runs on for quite a while longer. This second one goes on for a good while too. And a third sentence ends it here.** Back up now, all done here.";
    for (const step of [1, 3, 8, 20]) {
      const { conversation, output } = setup();
      await conversation.start();
      for (let i = step; i < text.length + step; i += step) conversation.onPartial(text.slice(0, i));
      conversation.onEvent(reply(text));
      for (let i = 0; i < 8; i++) {
        await flush();
        output.finish();
      }
      const said = output.played.map((wav) => wav.slice(4));
      expect(said.join(" ")).not.toContain("*");
      expect(said.join(" ")).toBe(toSpeech(text).pieces.join(" "));
    }
  });

  it("says signs in streamed text as the reply has them", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    const text =
      "Here is how the build goes today. It takes ~5 minutes and matches `*.ts` files, 2 * 3 jobs at once. After that it runs the whole test suite twice over, which takes a good while longer than the build itself.";
    conversation.onPartial(text.slice(0, text.indexOf("than")));
    conversation.onEvent(reply(text));
    for (let i = 0; i < 5; i++) {
      await flush();
      output.finish();
    }
    expect(output.played).toEqual(toSpeech(text).pieces.map((piece) => `wav:${piece}`));
    expect(output.played[1]).toContain("~5");
  });

  it("doesn't say a streamed list's count, which may not be its last", async () => {
    const text = `Open ones:\n\n${Array.from({ length: 10 }, (_, i) => `- #${12 + i}`).join("\n")}\n\nThat's all of them.`;
    for (const step of [10, 18, 29]) {
      const { conversation, output } = setup();
      await conversation.start();
      for (let i = step; i < text.length + step; i += step) conversation.onPartial(text.slice(0, i));
      conversation.onEvent(reply(text));
      for (let i = 0; i < 15; i++) {
        await flush();
        output.finish();
      }
      const said = output.played.map((wav) => wav.slice(4));
      expect(said.filter((piece) => / items:$/.test(piece))).toEqual([]);
      expect(said.at(-1)).toBe("That's all of them.");
    }
  });

  it("looks for each queued piece only a little past the one before, however many were gone earlier", async () => {
    let title: string | undefined;
    const { conversation, output } = setup({}, true, () => ({ prTitle: (n) => (n === 42 ? title : undefined) }));
    await conversation.start();
    // The second piece comes to read differently (gone), and the list's seventh item, "Done.", is
    // cut from it: the "Done." two pieces after the list isn't it.
    const items = Array.from({ length: 9 }, (_, i) => (i === 6 ? "- Done." : `- Item ${i + 1} is here.`)).join("\n");
    const text = `Intro is said first here today.\n\nThen #42 gets a mention here.\n\n${items}\n\nOne more paragraph sits here.\n\nDone.`;
    conversation.onPartial(text.slice(0, text.indexOf("- Item 8") + 6));
    title = "Faster builds";
    conversation.onEvent(reply(text));
    for (let i = 0; i < 15; i++) {
      await flush();
      output.finish();
    }
    const said = output.played.map((wav) => wav.slice(4));
    expect(said.slice(-3)).toEqual(["And three more, on screen.", "One more paragraph sits here.", "Done."]);
  });

  it("says a paragraph after a cut list that reads the same as an item it cut", async () => {
    const text = `First.\n\n${Array.from({ length: 10 }, () => "- Done.").join("\n")}\n\nDone.`;
    for (const step of [1, 4, 9]) {
      const { conversation, output } = setup();
      await conversation.start();
      for (let i = step; i < text.length + step; i += step) conversation.onPartial(text.slice(0, i));
      conversation.onEvent(reply(text));
      for (let i = 0; i < 15; i++) {
        await flush();
        output.finish();
      }
      expect(output.played.slice(-2)).toEqual(["wav:And four more, on screen.", "wav:Done."]);
    }
  });

  it("carries on by count when none of what was said is in the reply any more", async () => {
    const { conversation, spoken } = setup({}, true, () => ({ prTitle: (n) => (n === 7 ? "Faster builds" : undefined) }));
    await conversation.start();
    conversation.onPartial("Merged #7 just now, it went well. Next");
    await flush();
    // The same first piece, said another way once the reply's complete: not said again.
    conversation.onEvent(reply("Merged #7 just now, it went well in org/other. Next up is the release."));
    await flush();
    expect(spoken.map((s) => s.text)).toHaveLength(2);
    expect(spoken[1]!.text).toBe("Next up is the release.");
  });

  it("says a linked PR by its title, from the speech context it's given", async () => {
    const { conversation, spoken } = setup({}, true, () => ({ prTitle: (n) => (n === 42 ? "Fix the login page" : undefined) }));
    await conversation.start();
    conversation.onEvent(reply("I opened #42."));
    await flush();
    expect(spoken[0]!.text).toContain("Fix the login page");
  });

  it("speaks a turn picked up again after a restart from its start, even after being talked over", async () => {
    const { conversation, input, spoken } = setup({ transcribe: async () => "Hang on." });
    await conversation.start();
    conversation.setBusy(true);
    conversation.onPartial("The first sentence of this reply is here. The second");
    await flush();
    input.begin();
    input.talk(0.1);
    await flush();
    conversation.onEvent({ kind: "resumed", covers: [] });
    conversation.onPartial("Picking up where I left off. Then");
    await flush();
    expect(spoken.map((s) => s.text)).toEqual(["The first sentence of this reply is here.", "Picking up where I left off."]);
  });

  it("speaks the next message in a turn from its first piece", async () => {
    const { conversation, spoken } = setup();
    await conversation.start();
    conversation.onPartial("One. Two. Three");
    conversation.onEvent(reply("One. Two. Three."));
    conversation.onPartial("Again. More");
    await flush();
    expect(spoken.map((s) => s.text)).toEqual(["One.", "Two. Three.", "Again."]);
  });

  it("keeps speaking replies when the user talks while nothing is being said", async () => {
    const { conversation, input, output, sent } = setup();
    await conversation.start();
    input.talk();
    await flush();
    conversation.setBusy(true);
    conversation.onEvent(user());
    // "Oh, and also..." while it thinks.
    input.talk();
    await flush();
    expect(sent).toHaveLength(2);
    conversation.onEvent(reply("Sure."));
    await flush();
    expect(output.played).toEqual(["wav:Sure."]);
  });

  it("drops what Whisper makes of a noise", async () => {
    for (const noise of ["you", " Thank you. ", "Thanks for watching!", "Bye.", "Um..."]) {
      const { conversation, input, sent } = setup({ transcribe: async () => noise });
      await conversation.start();
      input.talk();
      await flush();
      expect(sent).toEqual([]);
    }
    const { conversation, input, sent } = setup({ transcribe: async () => "Thank you, that's all." });
    await conversation.start();
    input.talk();
    await flush();
    expect(sent).toEqual(["Thank you, that's all."]);
  });

  it("sends what's said before a pause and after it as one message, when the user carries on talking", async () => {
    const pending: ((text: string) => void)[] = [];
    const { conversation, input, sent } = setup({ transcribe: () => new Promise<string>((resolve) => pending.push(resolve)) });
    await conversation.start();
    input.talk();
    input.begin();
    pending[0]!("Can you check the PR for");
    await flush();
    expect(sent).toEqual([]);
    expect(conversation.status).toBe("hearing");
    input.quiet();
    await flush();
    pending[1]!("the voice branch?");
    await flush();
    expect(sent).toEqual(["Can you check the PR for the voice branch?"]);
  });

  it("sends what was held on its own when what followed wasn't speech", async () => {
    let finish!: (text: string) => void;
    const { conversation, input, sent } = setup({ transcribe: () => new Promise<string>((resolve) => (finish = resolve)) });
    await conversation.start();
    input.talk();
    // Something loud starts as they finish, so what they said is held for what follows...
    input.click();
    expect(conversation.status).toBe("hearing");
    finish("Check the build.");
    await flush();
    expect(sent).toEqual([]);
    // ...which goes quiet before it's long enough to be speech.
    input.quiet();
    await flush();
    expect(sent).toEqual(["Check the build."]);
  });

  it("goes back to listening when the thread goes idle without taking up what was sent", async () => {
    const { conversation, input } = setup();
    await conversation.start();
    conversation.setBusy(true);
    input.talk();
    await flush();
    expect(conversation.status).toBe("thinking");
    // The turn failed, so the queued message waits.
    conversation.setBusy(false);
    expect(conversation.status).toBe("listening");
  });

  it("lets go of a microphone that was being started (a permission prompt) when stopped", async () => {
    const { conversation, input, statuses } = setup();
    let allow!: () => void;
    const start = input.start.bind(input);
    input.start = (onAudio, onLost) => new Promise<void>((resolve) => (allow = () => void start(onAudio, onLost).then(resolve)));
    const started = conversation.start();
    await flush();
    conversation.stop();
    allow();
    await started;
    expect(input.stopped).toBe(2);
    expect(input.onAudio).toBe(null);
    expect(conversation.status).toBe("off");
    expect(statuses).toEqual(["starting", "off"]);
  });

  it("says a finished piece while the reply is still streaming, however its end arrives", async () => {
    const heading = setup();
    await heading.conversation.start();
    heading.conversation.onPartial("## The plan");
    heading.conversation.onPartial("## The plan\n\nFirst we");
    await flush();
    expect(heading.spoken.map((s) => s.text)).toEqual(["The plan."]);

    // A sentence's end split across two updates: its closing bracket in one, the space after it in the next.
    const reach = setup();
    await reach.conversation.start();
    const long = "Sure. I went through each failing test in the suite and fixed the ones that were broken by the big rename last week (all of them.)";
    reach.conversation.onPartial(long);
    reach.conversation.onPartial(`${long} Then`);
    await flush();
    expect(reach.spoken.map((s) => s.text)).toEqual(["Sure.", long.slice("Sure. ".length)]);

    // The piece before a sentence only done once that sentence grows too long to join it.
    const split = setup();
    await split.conversation.start();
    const first = "Sure. I went through each failing test in the suite (all of them.)";
    split.conversation.onPartial(first);
    split.conversation.onPartial(`${first} Then`);
    split.conversation.onPartial(`${first} Then I ran the whole test suite again`);
    split.conversation.onPartial(`${first} Then I ran the whole test suite again and it passed on the first try, every one of them`);
    await flush();
    expect(split.spoken.map((s) => s.text)).toEqual(["Sure.", "I went through each failing test in the suite (all of them.)"]);
  });

  it("goes back to listening when the turn ends or is stopped, even if busy is never seen to change", async () => {
    for (const end of [turnEnd, { kind: "interrupted" } as ThreadEvent]) {
      const { conversation, input } = setup();
      await conversation.start();
      input.talk();
      await flush();
      expect(conversation.status).toBe("thinking");
      conversation.onEvent(end);
      expect(conversation.status).toBe("listening");
    }
  });

  it("says once when the assistant is waiting on the user, and shows it", async () => {
    const { conversation, output } = setup();
    await conversation.start();
    conversation.setBusy(true);
    conversation.setBusy(true, true);
    await flush();
    expect(output.played).toEqual(["wav:It needs your answer on screen."]);
    output.finish();
    await flush();
    expect(conversation.status).toBe("waiting");
    conversation.setBusy(true, true);
    await flush();
    expect(output.played).toHaveLength(1);
    conversation.setBusy(true, false);
    expect(conversation.status).toBe("thinking");
  });

  it("gives back, rather than sends, what was held when transcribing what followed fails", async () => {
    const results: ((r: { text?: string; error?: Error }) => void)[] = [];
    const transcribe = () => new Promise<string>((resolve, reject) => results.push((r) => (r.error ? reject(r.error) : resolve(r.text!))));
    const { conversation, input, sent, errors } = setup({ transcribe });
    await conversation.start();
    input.talk();
    input.begin();
    results[0]!({ text: "Go ahead and merge the PR" });
    await flush();
    input.quiet();
    await flush();
    results[1]!({ error: new Error("whisper-server stopped") });
    await flush();
    expect(conversation.status).toBe("off");
    // Sent alone, it would say something else than what the user went on to say.
    expect(sent).toEqual([]);
    expect(errors).toEqual([{ err: new Error('whisper-server stopped What you said before that wasn\'t sent: "Go ahead and merge the PR"'), ended: true }]);
  });
});

describe("brief first", () => {
  const long = "Build passed. " + "Tests passed too. ".repeat(12);
  it.each(["More.", "go on", "details!", "Read it all?"])("plays the rest locally once for %s", async (command) => {
    const { conversation: c, input, output, sent, spoken } = setup({ transcribe: async () => command }, true, undefined, true);
    await c.start();
    c.onPartial(long);
    expect(spoken).toEqual([]);
    c.onEvent(reply(long));
    c.onEvent(turnEnd);
    await flush();
    output.finish();
    await flush();
    expect(c.status).toBe("listening");
    expect(spoken.map((p) => p.text)).toEqual(["Build passed."]);
    input.talk();
    await flush();
    expect(sent).toEqual([]);
    expect(spoken[1]?.text).toBe("Tests passed too.");
    expect(c.more()).toBe(false);
    input.talk(1, 0.4);
    await flush();
    expect(output.stops).toBe(1);
    expect(sent).toEqual([command]);
    c.stop();
  });
  it("offers the whole list after a tool question and plays it once in order", async () => {
    const availability: boolean[] = [];
    const { conversation: c, output, sent } = setup({}, true, undefined, true, (v) => availability.push(v));
    await c.start();
    const items = Array.from({ length: 10 }, (_, i) => "Check number " + (i + 1) + " passed.");
    const text = "Build passed.\n\n" + items.map((item) => "- " + item).join("\n");
    c.onEvent({
      kind: "reply",
      blocks: [
        { type: "text", text },
        { type: "tool", id: "q", name: "AskUserQuestion", input: { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] } },
      ],
    });
    async function drain() {
      await flush();
      while (output.busy) {
        output.finish();
        await flush();
      }
    }
    await drain();
    expect(output.played).toEqual(["wav:Proceed?", "wav:Build passed."]);
    expect(availability.at(-1)).toBe(true);
    expect(c.more()).toBe(true);
    await drain();
    expect(
      output.played
        .slice(2)
        .map((wav) => wav.slice(4))
        .join(" "),
    ).toBe(["Ten items:", ...items].join(" "));
    expect(availability.at(-1)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("keeps details for a separate tool question until a newer answer replaces them", async () => {
    const { conversation: c, spoken, output } = setup({}, true, undefined, true);
    await c.start();
    c.onEvent(reply(long));
    c.onEvent(reply("Ready. " + "New details. ".repeat(20)));
    c.onEvent({
      kind: "reply",
      blocks: [{ type: "tool", id: "q", name: "AskUserQuestion", input: { questions: [{ question: "Continue?", options: [{ label: "Yes" }] }] } }],
    });
    expect(c.more()).toBe(true);
    await flush();
    while (output.busy) {
      output.finish();
      await flush();
    }
    expect(spoken.map((p) => p.text).join(" ")).toContain("New details.");
    expect(spoken.map((p) => p.text).join(" ")).not.toContain("Tests passed too.");
    c.onEvent(reply(long));
    c.onEvent(reply("OK."));
    expect(c.more()).toBe(false);
    c.stop();
  });

  it("accepts a tap, sends ordinary speech and clears stale details", async () => {
    const { conversation: c, input, sent } = setup({ transcribe: async () => "More tests." }, true, undefined, true);
    await c.start();
    c.onEvent(reply(long));
    expect(c.more()).toBe(true);
    c.onEvent(reply(long));
    input.talk(1, 0.4);
    await flush();
    expect(sent).toEqual(["More tests."]);
    expect(c.more()).toBe(false);
  });
  it("reads short replies and tool questions without offering more", async () => {
    const { conversation: c, spoken } = setup({}, true, undefined, true);
    await c.start();
    c.onEvent(reply("Done. All green."));
    await flush();
    expect(spoken.map((p) => p.text)).toEqual(["Done.", "All green."]);
    expect(c.more()).toBe(false);
    c.onEvent({
      kind: "reply",
      blocks: [{ type: "tool", id: "q", name: "AskUserQuestion", input: { questions: [{ question: "Which branch?", options: [{ label: "main" }] }] } }],
    });
    expect(spoken.map((p) => p.text).join(" ")).toContain("Which branch?");
    expect(c.more()).toBe(false);
  });
});

describe("model-written speech", () => {
  const long = "The build passed. " + "The logs are available. ".repeat(12);
  it("speaks the utility answer first and reads the original from the start on request", async () => {
    const brief = vi.fn(async () => "Your build is green.");
    const { conversation: c, input, output, sent, spoken } = setup({ brief, transcribe: async () => "More." }, true, undefined, true);
    await c.start();
    c.onPartial(long);
    expect(brief).not.toHaveBeenCalled();
    c.onEvent(reply(long), 12);
    c.onEvent(turnEnd);
    await flush();
    expect(brief).toHaveBeenCalledWith(12);
    expect(spoken.map((p) => p.text)).toEqual(["Your build is green."]);
    output.finish();
    await flush();
    input.talk();
    await flush();
    while (output.busy) {
      output.finish();
      await flush();
    }
    expect(
      output.played
        .slice(1)
        .map((w) => w.slice(4))
        .join(" "),
    ).toBe(long.trim());
    expect(sent).toEqual([]);
    expect(c.more()).toBe(false);
  });

  it.each(["", "**The build passed.**", "The build passed.", null])("keeps the exact question if the model omits it or fails (%s)", async (answer) => {
    const brief = async () => {
      if (answer === null) throw new Error("offline");
      return answer;
    };
    const { conversation: c, spoken } = setup({ brief }, true, undefined, true);
    await c.start();
    c.onEvent(reply(long + "Should I deploy it now?"), 12);
    await flush();
    expect(spoken.map((p) => p.text)).toEqual(["Should I deploy it now?"]);
    c.stop();
  });

  it("falls back on the device deadline even if the bridge hangs, ignoring late output", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (text: string) => void;
      const model = new Promise<string>((done) => (resolve = done));
      const { conversation: c, spoken, output } = setup({ brief: () => model }, true, undefined, true);
      await c.start();
      c.onEvent(reply(long), 12);
      expect(c.status).toBe("thinking");
      await vi.advanceTimersByTimeAsync(3000);
      expect(spoken.map((p) => p.text)).toEqual(["The build passed."]);
      resolve("Late answer.");
      await vi.advanceTimersByTimeAsync(1);
      expect(spoken).toHaveLength(1);
      output.finish();
      await vi.advanceTimersByTimeAsync(1);
      expect(c.more()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      while (output.busy) {
        output.finish();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(
        output.played
          .slice(1)
          .map((w) => w.slice(4))
          .join(" "),
      ).toBe(long.trim());
      c.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps speech ordered when two model answers arrive in reverse", async () => {
    const pending = new Map<number, (text: string) => void>();
    const { conversation: c, output } = setup({ brief: (seq) => new Promise((resolve) => pending.set(seq, resolve)) }, true, undefined, true);
    await c.start();
    c.onEvent(reply(long + "Should I deploy?"), 12);
    c.onEvent(reply(long), 13);
    pending.get(13)!("The build is green.");
    pending.get(12)!("Should I deploy? This is late.");
    await flush();
    while (output.busy) {
      output.finish();
      await flush();
    }
    expect(output.played).toEqual(["wav:Should I deploy?", "wav:The build is green."]);
    expect(c.more()).toBe(true);
    await flush();
    while (output.busy) {
      output.finish();
      await flush();
    }
    expect(
      output.played
        .slice(2)
        .map((w) => w.slice(4))
        .join(" "),
    ).toBe(long.trim());
    c.stop();
  });

  it.each(["barge", "stop", "message", "more"])("discards pending speech after %s", async (action) => {
    let resolve!: (text: string) => void;
    const model = new Promise<string>((done) => (resolve = done));
    const { conversation: c, input, spoken } = setup({ brief: () => model }, true, undefined, true);
    await c.start();
    c.onEvent(reply(long), 12);
    if (action === "stop") c.stop();
    if (action === "barge") input.begin();
    if (action === "message") c.onEvent(user());
    if (action === "more") expect(c.more()).toBe(true);
    resolve("Late answer.");
    await flush();
    expect(spoken[0]?.text).toBe(action === "more" ? "The build passed." : undefined);
    expect(spoken.some((p) => p.text === "Late answer.")).toBe(false);
    c.stop();
  });

  it("never requests a model for short replies, muted playback or streaming mode", async () => {
    const brief = vi.fn(async () => "unused");
    for (const [enabled, speaks, text] of [
      [true, true, "Done."],
      [true, false, long],
      [false, true, long],
    ] as const) {
      const { conversation: c } = setup({ brief }, speaks, undefined, enabled);
      await c.start();
      c.onEvent(reply(text), 1);
      c.stop();
    }
    expect(brief).not.toHaveBeenCalled();
  });
});
