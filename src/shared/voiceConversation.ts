// Hands-free conversation with the assistant: listen, send what's said, speak the reply as it's
// written, and stop speaking the moment the user talks over it. Kept free of DOM and Node APIs, and
// of any one device: it hears through an AudioInput and speaks through an AudioOutput, so the Mac's
// window, a phone's browser, or later another device (glasses) can each plug in their own. It's fed
// the thread's events (its streaming text and stored events) and told when the thread is busy.
//
// Speech in: VoiceActivity finds each utterance; each is transcribed (in order) and sent as a message.
// Speech out: the reply is cut into pieces (speakable.ts) as it streams in, and each finished piece is
// spoken while the next is still being written, so the first words play soon after it starts.
// Barge-in: speech heard while it's speaking stops the audio at once, drops what was waiting to be
// said, and keeps quiet for the rest of that reply, until the user's next message or the turn's end.

import { speakableText, speechPieces } from "./speakable";
import { replyText, type ThreadEvent } from "./types";
import { type VoiceActivityOptions, VoiceActivity } from "./voiceActivity";

export type ConversationStatus =
  /** Not in a conversation. */
  | "off"
  /** Getting the microphone and the speech model. */
  | "starting"
  /** Waiting for the user to talk. */
  | "listening"
  /** The user is talking. */
  | "hearing"
  /** Turning what they said into text. */
  | "transcribing"
  /** The assistant is working on it. */
  | "thinking"
  /** The assistant is waiting on the user: an approval or a question, answered on screen. */
  | "waiting"
  /** The assistant's reply is being spoken. */
  | "speaking";

/** Where the conversation hears from: a microphone, as 16 kHz mono samples. */
export interface AudioInput {
  /**
   * Starts sending audio to `onAudio`. Rejects if it can't (no microphone, not allowed). `onLost` is
   * for when it stops by itself afterwards (unplugged, the page put away).
   */
  start(onAudio: (pcm: Float32Array) => void, onLost: (reason: string) => void): Promise<void>;
  stop(): void;
}

/** Where the conversation speaks: plays WAV files, one at a time. */
export interface AudioOutput {
  /** Plays base64 of a WAV file. Settles when it has finished, or been stopped; rejects if it can't play. */
  play(wav: string): Promise<void>;
  /** Stops what's playing at once. */
  stop(): void;
}

/** What the conversation needs done elsewhere: on the Mac, through window.nimis. */
export interface ConversationService {
  /** Gets the speech-to-text model ready. Rejects if it can't be used. */
  prepare(): Promise<void>;
  /** 16 kHz mono samples as text. */
  transcribe(pcm: Float32Array): Promise<string>;
  /**
   * Speaks `text` as base64 of a WAV file. `reading` is the same for every piece of one reply and new
   * for the next, so a reply that was talked over is dropped where it waits (NimisApi.readAloud).
   * Missing when replies aren't to be spoken (Read aloud is off).
   */
  speak?(text: string, reading: string): Promise<string>;
  /** Sends what the user said to the assistant. */
  send(text: string): Promise<void>;
}

export interface ConversationOptions {
  input: AudioInput;
  output: AudioOutput;
  service: ConversationService;
  /** Turns a reply's markdown into what's said: speakableText by default. Where a shorter, spoken rewording would go. */
  toSpeech?: (markdown: string) => string;
  /** Told each time the status changes. */
  onStatus: (status: ConversationStatus) => void;
  /**
   * Told about a problem. `ended` when the conversation stopped because of it; otherwise it carries
   * on without what failed (a reply that couldn't be spoken stays on screen, and later ones aren't spoken).
   */
  onError: (err: unknown, ended: boolean) => void;
  /** Starts readings' ids, as "<page>/": the page the conversation is on (see NimisApi.readAloud). */
  readingPrefix: string;
  voiceActivity?: Partial<VoiceActivityOptions>;
}

/** Whisper's way of saying it heard nothing ("[BLANK_AUDIO]", "(silence)", "[Music]"). */
const NOTHING_SAID = /^\s*(?:[[(][^\])]*[\])]\s*)*$/;

/**
 * What Whisper tends to make of a noise that isn't speech (typing, a chair, a cough), compared without
 * case or punctuation. Sending one would start a turn nobody asked for.
 */
const FILLER = new Set(["you", "thank you", "thanks", "thank you very much", "thank you so much", "thanks for watching", "thank you for watching", "bye", "bye bye", "uh", "um", "hmm", "mm", "oh", "so"]);

/** `text` as Whisper gave it, or "" when it's nothing anyone said. */
function heardText(text: string): string {
  const trimmed = text.trim();
  if (NOTHING_SAID.test(trimmed)) return "";
  const words = trimmed.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();
  return !words || FILLER.has(words) ? "" : trimmed;
}

/** How many pieces are spoken ahead of the one playing, so each is ready when the one before ends. */
const LOOKAHEAD = 2;

/** Where a sentence or paragraph ends in streamed text: only then can a new piece be ready to say. */
const PIECE_END = /[.!?…]["')\]]*\s|\n/;
/** How far back from the last cut to look for one, so an end split across two updates (`.)` then ` `) is found. */
const PIECE_END_REACH = 8;
/**
 * How much text can stream in with no sentence ending before it's cut up again anyway: a piece also
 * ends when the sentence after it grows too long to join it (speechPieces).
 */
const PIECE_GROWTH = 40;

/** What's said when the assistant stops to wait on the user. */
const WAITING = "It needs your answer on screen.";

/** Tells one conversation's readings from another's, so a new one doesn't wait behind what an old one left. */
let conversations = 0;

interface Piece {
  text: string;
  wav?: Promise<string>;
}

export class VoiceConversation {
  private current: ConversationStatus = "off";
  private readonly voice: VoiceActivity;
  private readonly toSpeech: (markdown: string) => string;
  private readonly id = ++conversations;
  /** Bumped by stop(), so what an older conversation was waiting on is ignored when it comes back. */
  private session = 0;
  /** Utterances waiting to be transcribed, in order. */
  private heard: Float32Array[] = [];
  /** What was said and not sent yet: held while the user carries on talking, to go with what follows. */
  private unsent = "";
  private transcribing = false;
  /** Sent, and the thread hasn't been seen busy or idle since. */
  private awaiting = 0;
  private busy = false;
  private waiting = false;
  /** What's waiting to be said, the first being said (or about to be). */
  private pieces: Piece[] = [];
  private playing = false;
  /** Bumped when speech is cut off, so a piece being readied for what was cut off isn't played. */
  private reply = 0;
  /**
   * The reply being written: its text blocks that are done (streamed text starts over at each), the
   * one being written, how many of their pieces have been queued, and how long the text was when last cut up.
   */
  private message = { done: "", block: "", queued: 0, cut: 0 };
  /** Talked over: the rest of that turn's replies aren't said. */
  private muted = false;
  private speaks: boolean;
  /** Listening: started, and not stopped since. */
  private ready = false;

  constructor(private readonly options: ConversationOptions) {
    this.voice = new VoiceActivity(options.voiceActivity);
    this.toSpeech = options.toSpeech ?? speakableText;
    this.speaks = !!options.service.speak;
  }

  get status(): ConversationStatus {
    return this.current;
  }

  /** How loud the microphone is, from 0 to 1, for a meter. */
  get level(): number {
    return this.current === "off" ? 0 : this.voice.level;
  }

  /** Starts listening. Settles once it is, or once it has failed (told through onError). */
  async start(): Promise<void> {
    if (this.current !== "off") return;
    const session = ++this.session;
    this.set("starting");
    try {
      await this.options.service.prepare();
      if (session !== this.session) return;
      await this.options.input.start(
        (pcm) => session === this.session && this.hear(pcm),
        (reason) => session === this.session && this.fail(new Error(reason)),
      );
    } catch (err) {
      if (session === this.session) this.fail(err);
      return;
    }
    // Stopped while the microphone was starting: let go of it.
    if (session !== this.session) return this.options.input.stop();
    this.ready = true;
    this.update();
  }

  /** Ends the conversation: lets go of the microphone, stops speaking, and drops what wasn't sent. */
  stop(): void {
    if (this.current === "off") return;
    this.session++;
    this.ready = false;
    this.options.input.stop();
    this.cutOff();
    this.voice.reset();
    this.heard = [];
    this.unsent = "";
    this.transcribing = false;
    this.awaiting = 0;
    this.muted = false;
    this.newMessage();
    this.set("off");
  }

  /** Stops speaking (a tap, or Escape), and keeps quiet for the rest of the turn, as talking over it does. */
  interrupt(): void {
    if (!this.playing && !this.pieces.length) return;
    this.cutOff();
    this.muted = true;
    this.update();
  }

  /** Something to say that isn't a reply (an update from elsewhere), said after what's being said. */
  announce(text: string): void {
    if (this.current === "off" || !this.speaks) return;
    this.say(speechPieces(this.toSpeech(text)));
  }

  /**
   * Whether the thread is working on a turn, and whether that turn is waiting on the user (an
   * approval or a question). Either way, what was sent has been taken up (or dropped).
   */
  setBusy(busy: boolean, waiting = false): void {
    this.awaiting = 0;
    this.busy = busy;
    // Said once each time it starts waiting: the approval card or question isn't spoken itself.
    if (waiting && !this.waiting) this.announce(WAITING);
    this.waiting = waiting;
    this.update();
  }

  /**
   * The text block the assistant is writing now (thread-partial), or null once it's done or gone.
   * A message's text blocks stream one after another, each from the start.
   */
  onPartial(text: string | null): void {
    if (this.current === "off" || this.muted || !this.speaks || text === null) return;
    const m = this.message;
    if (m.block && !text.startsWith(m.block)) m.done = m.done ? `${m.done}\n\n${m.block}` : m.block;
    m.block = text;
    const full = m.done ? `${m.done}\n\n${m.block}` : m.block;
    // Cut up again only once a sentence or paragraph has ended since, or the text has grown a fair bit:
    // before that, no new piece can be done. Each cut parses all the markdown so far.
    if (full.length - m.cut < PIECE_GROWTH && !PIECE_END.test(full.slice(Math.max(0, m.cut - PIECE_END_REACH)))) return;
    m.cut = full.length;
    // The last may not be finished yet: it's said once the next starts, or the reply arrives.
    this.sayFrom(speechPieces(this.toSpeech(full)).slice(0, -1));
  }

  /** A stored event in the thread (thread-event). */
  onEvent(event: ThreadEvent): void {
    if (this.current === "off") return;
    switch (event.kind) {
      case "user":
        // The user's next message: what follows answers it.
        this.muted = false;
        break;
      case "reply":
        if (event.agent) return;
        // All its text blocks, the way they streamed.
        if (!this.muted && this.speaks) this.sayFrom(speechPieces(this.toSpeech(replyText(event, "\n\n"))));
        break;
      case "turn-end":
        if (event.agent) return;
        this.muted = false;
        this.awaiting = 0;
        break;
      case "interrupted":
      case "error":
        this.muted = false;
        this.awaiting = 0;
        break;
      default:
        return;
    }
    this.newMessage();
    this.update();
  }

  private newMessage(): void {
    this.message = { done: "", block: "", queued: 0, cut: 0 };
  }

  /** The reply's pieces past those already queued. */
  private sayFrom(pieces: string[]): void {
    const fresh = pieces.slice(this.message.queued);
    this.message.queued = Math.max(this.message.queued, pieces.length);
    this.say(fresh);
  }

  private say(texts: string[]): void {
    if (!texts.length) return;
    this.pieces.push(...texts.map((text) => ({ text })));
    if (this.playing) this.readyAhead();
    else void this.play();
  }

  /** Starts speaking the pieces next in line that aren't being spoken yet. */
  private readyAhead(): void {
    const speak = this.options.service.speak;
    if (!speak) return;
    const reading = `${this.options.readingPrefix}${this.id}-${this.session}-${this.reply}`;
    for (const piece of this.pieces.slice(0, LOOKAHEAD + 1)) piece.wav ??= speak(piece.text, reading);
  }

  private async play(): Promise<void> {
    const session = this.session;
    const reply = this.reply;
    if (!this.options.service.speak) return;
    this.playing = true;
    this.update();
    try {
      while (this.pieces.length && session === this.session && reply === this.reply) {
        this.readyAhead();
        const wav = await this.pieces[0]!.wav!;
        if (session !== this.session || reply !== this.reply) return;
        await this.options.output.play(wav);
        if (session !== this.session || reply !== this.reply) return;
        this.pieces.shift();
      }
    } catch (err) {
      if (session !== this.session || reply !== this.reply) return;
      // Carry on without speaking: the replies are still on screen.
      this.speaks = false;
      this.pieces = [];
      this.options.onError(err, false);
    } finally {
      if (session === this.session && reply === this.reply) {
        this.playing = false;
        this.update();
      }
    }
  }

  /** Stops the audio and drops what was waiting to be said. */
  private cutOff(): void {
    this.reply++;
    // What's being readied for it is let go: its result is ignored, and a failure isn't reported.
    for (const piece of this.pieces) piece.wav?.catch(() => {});
    this.pieces = [];
    if (this.playing) this.options.output.stop();
    this.playing = false;
  }

  private hear(pcm: Float32Array): void {
    this.voice.setGuarded(this.playing);
    for (const event of this.voice.push(pcm)) {
      if (event.type === "start") {
        // Talked over: stop now, rather than once they've finished.
        if (this.playing || this.pieces.length) {
          this.cutOff();
          this.muted = true;
          this.voice.setGuarded(false);
        }
      } else if (event.type === "end") {
        this.heard.push(event.pcm);
        void this.transcribeNext();
      } else if (this.unsent) {
        // What was held for this turned out not to be speech: send it on its own.
        void this.transcribeNext();
      }
      this.update();
    }
  }

  /**
   * Transcribes what was heard, in order, and sends it. What's said while the user carries on talking
   * (a pause to think mid-sentence) is held and sent with what follows, as one message.
   */
  private async transcribeNext(): Promise<void> {
    if (this.transcribing) return;
    const session = this.session;
    this.transcribing = true;
    this.update();
    try {
      while (session === this.session) {
        const pcm = this.heard.shift();
        if (pcm) {
          const text = heardText(await this.options.service.transcribe(pcm));
          if (session !== this.session) return;
          if (text) this.unsent = this.unsent ? `${this.unsent} ${text}` : text;
          continue;
        }
        if (!this.unsent || this.voice.speaking) break;
        const text = this.unsent;
        this.unsent = "";
        this.awaiting++;
        this.update();
        try {
          await this.options.service.send(text);
        } catch (err) {
          if (session !== this.session) return;
          this.awaiting = Math.max(0, this.awaiting - 1);
          this.options.onError(err, false);
        }
      }
    } catch (err) {
      if (session !== this.session) return;
      // What was already heard, and held for what followed, still goes.
      const held = this.unsent;
      this.fail(err);
      if (held) this.options.service.send(held).catch((e: unknown) => this.options.onError(e, true));
    } finally {
      if (session === this.session) {
        this.transcribing = false;
        this.update();
      }
    }
  }

  private fail(err: unknown): void {
    this.stop();
    this.options.onError(err, true);
  }

  private update(): void {
    // Still "starting" until the microphone is on.
    if (!this.ready) return;
    this.set(
      this.voice.speaking ? "hearing"
      : this.playing ? "speaking"
      : this.transcribing ? "transcribing"
      : this.waiting ? "waiting"
      : this.awaiting || this.busy ? "thinking"
      : "listening",
    );
  }

  private set(status: ConversationStatus): void {
    if (status === this.current) return;
    this.current = status;
    this.options.onStatus(status);
  }
}
