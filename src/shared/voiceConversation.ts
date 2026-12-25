// Hands-free conversation with the assistant: listen, send what's said, speak the reply as it's
// written, and stop speaking the moment the user talks over it. Kept free of DOM and Node APIs, and
// of any one device: it hears through an AudioInput and speaks through an AudioOutput, so the Mac's
// window, a phone's browser, or later another device (glasses) can each plug in their own. It's fed
// the thread's events (its streaming text and stored events) and told when the thread is busy.
//
// Speech in: VoiceActivity finds each utterance; each is transcribed (in order) and sent as a message.
// Speech out: brief mode waits for completed text and offers the original on request. Otherwise
// each finished piece is spoken as the reply streams in (speakable.ts).
// Barge-in: speech heard while it's speaking stops the audio at once, drops what was waiting to be
// said, and keeps quiet for the rest of that reply, until the user's next message or the turn's end.

import { BRIEF_WAIT_MS, readSpokenBrief, replyBrief } from "./brief";
import { questionsIn } from "./questions";
import { type SpeechContext, speechPieces, toSpeech } from "./speakable";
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
  /** Ask the configured utility model about a stored assistant reply. */
  brief?(seq: number): Promise<string | null>;
  /**
   * Speaks `text` as base64 of a WAV file. `reading` stays the same until speech is cut off (talked
   * over, interrupted or stopped) and is new after that, unique within this conversation, so what was
   * cut off can be dropped where it waits (NimisApi.readAloud). Missing when replies aren't to be
   * spoken (Read aloud is off).
   */
  speak?(text: string, reading: string): Promise<string>;
  /** Sends what the user said to the assistant. */
  send(text: string): Promise<void>;
}

export interface ConversationOptions {
  briefFirst?: boolean;
  onMore?: (available: boolean) => void;
  input: AudioInput;
  output: AudioOutput;
  service: ConversationService;
  /** What speech knows beyond a reply's text (PR titles), asked each time a reply is cut up (see toSpeech). */
  speechContext?: () => SpeechContext;
  /** Told each time the status changes. */
  onStatus: (status: ConversationStatus) => void;
  /**
   * Told about a problem. `ended` when the conversation stopped because of it; otherwise it carries
   * on without what failed (a reply that couldn't be spoken stays on screen, and later ones aren't spoken).
   */
  onError: (err: unknown, ended: boolean) => void;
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

/** How many pieces are spoken ahead of the one playing, so each is ready when the one before ends (as in readAloudPlayer.ts). */
const LOOKAHEAD = 2;

/** Where a sentence or paragraph ends in streamed text (as speechPieces ends sentences): only then can a new piece be ready to say. */
const PIECE_END = /[.!?…]["')\]]*\s|\n/;
/** How far back from the last cut to look for one, so an end split across two updates (`.)` then ` `) is found. */
const PIECE_END_REACH = 8;
/**
 * How much text can stream in with no sentence ending before it's cut up again anyway: a piece also
 * ends when the sentence after it grows too long to join it (speechPieces).
 */
const PIECE_GROWTH = 40;

/** How many pieces can appear between two that were queued one after the other: a list's announcement. */
const SHIFT_REACH = 1;

/** A list's announcement (speakable.ts): streamed, its count may not be the list's last. */
const LIST_COUNT = /^\w+ items:$/;

/** A piece's words alone, to tell whether two pieces say the same. */
const words = (piece: string) => piece.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Stands in VoiceConversation.owed for the rest of the turn under way, when that's the user's. */
const THIS_TURN = "this turn";

/** What's said when the assistant stops to wait on the user. */
const WAITING = "It needs your answer on screen.";

/** How a reply's text blocks are joined, both as they stream in and once the reply is stored: the same, so their pieces line up. */
const BLOCK_JOIN = "\n\n";

interface Piece {
  text: string;
  wav?: Promise<string>;
}

export class VoiceConversation {
  private current: ConversationStatus = "off";
  private readonly voice: VoiceActivity;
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
  private cuts = 0;
  /**
   * The reply being written: its text blocks that are done (streamed text starts over at each), the
   * one being written, the pieces of it queued so far (or passed over while muted), how long the
   * text was when last cut up, and what speech knows for it (read once, so its pieces don't change
   * wording partway through, a PR's title coming in, say).
   */
  private message: { done: string; block: string; queued: string[]; cut: number; context?: SpeechContext } = { done: "", block: "", queued: [], cut: 0 };
  /** Talked over: the rest of that turn's replies aren't said. */
  private muted = false;
  /** Quiet hours hold what the thread last said (see the "turn-end" event's `quiet`): it's only written. */
  private held = false;
  /** Sleep mode: only what answers the user is said (see setAnswersOnly). */
  private answersOnly = false;
  /** The user's messages the thread hasn't finished answering, by uuid, or THIS_TURN. */
  private owed: string[] = [];
  private speaks: boolean;
  private rest = "";
  private pendingBrief?: (answer: string | null, discard?: boolean) => void;

  private speakReply(text: string, seq?: number): void {
    // A second reply can arrive before the model answers. Finish the previous
    // brief locally first, so its questions aren't skipped or played out of order.
    this.pendingBrief?.(null);
    const { brief, rest, spoken, required } = replyBrief(text, this.options.speechContext?.());
    const generate = this.options.service.brief;
    if (!brief || !generate || seq === undefined) {
      this.remember(brief ? rest : "");
      this.say(speechPieces(brief ?? rest));
      return;
    }

    this.remember(spoken);
    const finish = (answer: string | null, discard = false) => {
      if (this.pendingBrief !== finish) return;
      clearTimeout(timer);
      this.pendingBrief = undefined;
      if (discard) return;
      const summary = answer && readSpokenBrief(answer, required);
      this.say(speechPieces(summary || brief));
    };
    const timer = setTimeout(() => finish(null), BRIEF_WAIT_MS);
    this.pendingBrief = finish;
    void generate(seq).then(answer => finish(answer), () => finish(null));
  }

  private remember(rest: string): void {
    this.pendingBrief?.(null, true);
    this.rest = rest;
    this.options.onMore?.(!!rest);
  }

  /** A tap and a spoken request consume the same continuation, once. */
  more(): boolean {
    if (!this.rest) return false;
    const rest = this.rest;
    this.remember("");
    this.say(speechPieces(rest));
    return true;
  }
  /** Listening: started, and not stopped since. */
  private ready = false;

  constructor(private readonly options: ConversationOptions) {
    this.voice = new VoiceActivity(options.voiceActivity);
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
    this.missed();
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
    this.remember("");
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

  /** Silence the conversation without ending capture. Remains off across turns. */
  setSpeech(enabled: boolean): void {
    this.speaks = enabled && !!this.options.service.speak;
    if (!this.speaks) {
      this.interrupt();
      this.remember("");
    }
  }

  /** Sleep mode: says only what answers the user, not turns the thread takes by itself, such as when a worker finishes. */
  setAnswersOnly(on: boolean): void {
    this.answersOnly = on;
  }

  /** What the thread was sent isn't known, as the conversation just started or the connection dropped. A turn under way counts as the user's. */
  missed(): void {
    this.owed = this.busy || this.awaiting ? [THIS_TURN] : [];
  }

  /** Whether what the thread is saying isn't for now, as the user didn't ask for it. */
  private get unasked(): boolean {
    return this.answersOnly && !this.owed.length;
  }

  /** Stops speaking (a tap, or Escape), and keeps quiet for the rest of the turn, as talking over it does. */
  interrupt(): void {
    if (!this.playing && !this.pieces.length && !this.pendingBrief) return;
    this.pendingBrief?.(null, true);
    this.cutOff();
    this.muted = true;
    this.update();
  }

  /** Something to say that isn't a reply (an update from elsewhere), said after what's being said. */
  announce(text: string): void {
    if (this.current === "off" || !this.speaks || this.unasked) return;
    this.say(this.speechOf(text));
  }

  /**
   * Whether the thread is working on a turn, and whether that turn is waiting on the user (an
   * approval or a question). Either way, what was sent has been taken up (or dropped).
   */
  setBusy(busy: boolean, waiting = false): void {
    this.awaiting = 0;
    this.busy = busy;
    // Its end may have been lost with the connection.
    if (!busy) this.owed = this.owed.filter((id) => id !== THIS_TURN);
    // Announce waiting once. Reply events supply any spoken questions.
    if (waiting && !this.waiting && !this.held) this.announce(WAITING);
    this.waiting = waiting;
    this.update();
  }

  /**
   * The text block the assistant is writing now (thread-partial), or null once it's done or gone.
   * A message's text blocks stream one after another, each from the start.
   * `quiet` when quiet hours hold it.
   */
  onPartial(text: string | null, quiet = false): void {
    // Followed while muted too, so a steered-in message unmutes it where the reply is, not where it was talked over.
    if (this.options.briefFirst || this.current === "off" || !this.speaks || quiet || this.unasked || text === null) return;
    const m = this.message;
    if (m.block && !text.startsWith(m.block)) m.done += m.block + BLOCK_JOIN;
    m.block = text;
    const full = m.done + m.block;
    // Cut up again only once a sentence or paragraph has ended since, or the text has grown a fair bit:
    // before that, no new piece can be done. Each cut parses all the markdown so far.
    if (full.length - m.cut < PIECE_GROWTH && !PIECE_END.test(full.slice(Math.max(0, m.cut - PIECE_END_REACH)))) return;
    m.cut = full.length;
    // The last piece may not be finished yet: it's said once the next starts, or the reply arrives.
    // A list's count isn't said from streamed text, where it may not be the list's last.
    this.sayFrom(this.messageSpeech(closeOpen(full)).slice(0, -1).filter((piece) => !LIST_COUNT.test(piece)));
  }

  /** A stored event in the thread (thread-event). */
  onEvent(event: ThreadEvent, seq?: number): void {
    if (this.current === "off") return;
    switch (event.kind) {
      case "user":
        this.remember("");
        if ((event.fromUser || event.dashboardAnswers) && event.uuid) this.owed.push(event.uuid);
        // The user's next message: what follows answers it. It can arrive mid-reply (steered in), so
        // what's being written carries on from where it was, rather than being said again.
        this.muted = false;
        this.held = false;
        this.update();
        return;
      case "reply":
        if (event.agent) return;
        this.held = !!event.quiet || this.unasked;
        // All its text blocks, the way they streamed.
        if (this.speaks && !this.muted && !this.held) {
          const text = replyText(event, BLOCK_JOIN);
          const questions = event.blocks.flatMap(b => b.type === "tool" ? questionsIn(b.name, b.input) ?? [] : []);
          // Codex may send the question in a separate block after its explanation.
          for (const q of questions) this.say(speechPieces(q.question));
          if (this.options.briefFirst && text.trim()) {
            this.speakReply(text, seq);
          } else this.sayFrom(this.messageSpeech(text));
        }
        break;
      case "turn-end":
        if (event.agent) return;
        // The next message may have been taken before this is told. A turn the agent started itself names none.
        this.owed = this.owed.filter((id) => id !== THIS_TURN && !event.answers?.includes(id));
        this.muted = false;
        this.awaiting = 0;
        break;
      case "interrupted":
      case "error":
      // Picked up again after a restart: what follows is a new message, not more of the last.
      case "resumed":
        // A resumed turn's end names the message that resumed it, not those it answers. Those sent again it does name.
        this.owed = event.kind === "resumed" && this.owed.length ? [THIS_TURN, ...this.owed.filter((id) => event.resends?.includes(id))] : [];
        this.remember("");
        this.muted = false;
        this.awaiting = 0;
        break;
      case "session":
      case "tool-results":
      case "compacted":
      case "task":
      case "setup":
      case "denied":
      case "auto-answered":
      case "usage":
      case "linked":
      case "auto-settled":
      case "worktree-removed":
      case "new-session":
      case "provider-switched":
      case "rolled-back":
      case "handoff":
      case "imported":
      case "import-end":
        return;
      case "user-answer":
        this.owed.push(THIS_TURN);
        return;
      default: {
        const unhandled: never = event;
        return unhandled;
      }
    }
    this.newMessage();
    this.update();
  }

  private newMessage(): void {
    this.message = { done: "", block: "", queued: [], cut: 0 };
  }

  /** Markdown as the pieces it's spoken in; `context` when it's the reply being written. */
  private speechOf(markdown: string, context = this.options.speechContext?.() ?? {}): string[] {
    return toSpeech(markdown, context).pieces;
  }

  /** The reply being written as the pieces it's spoken in, with the same context throughout. */
  private messageSpeech(markdown: string): string[] {
    this.message.context ??= this.options.speechContext?.() ?? {};
    return this.speechOf(markdown, this.message.context);
  }

  /**
   * The reply's pieces past those already queued, said unless it's muted. A reply's speech isn't
   * always what it was with more on the end: a list is announced ("Four items:") once it's long
   * enough, and cut short ("And three more, on screen.") once it's too long. So the queued pieces are
   * found again in order, each a little after the one before (skipping any that are gone, and
   * comparing only their words, so markers a streamed piece had don't count), and it carries on
   * after the last found, rather than after as many pieces as were queued.
   * Streamed, a list's announcement isn't said, and a seventh item may be said before the list is
   * cut short, so "And five more" can cover four: close enough for speech, and nothing's said twice.
   */
  private sayFrom(pieces: string[]): void {
    const queued = this.message.queued;
    const was = queued.map(words);
    const now = pieces.map(words);
    let from = -1;
    // Queued pieces passed over since the last found: each moves where the next is expected along one.
    let gone = 0;
    was.forEach((key, i) => {
      const at = now.indexOf(key, from + 1);
      // Not when what it passes over is the next queued piece: then this one's gone, and a later
      // piece only says the same.
      const passes = at >= 0 && i + 1 < was.length && now.slice(from + 1, at).includes(was[i + 1]!);
      if (at >= 0 && at <= from + 1 + gone + SHIFT_REACH && !passes) {
        from = at;
        gone = 0;
      } else gone++;
    });
    const fresh = pieces.slice(from < 0 ? queued.length : from + 1);
    queued.push(...fresh);
    if (!this.muted) this.say(fresh);
  }

  private say(texts: string[]): void {
    if (!this.speaks) return;
    if (!texts.length) return;
    this.pieces.push(...texts.map((text) => ({ text })));
    if (this.playing) this.readyAhead();
    else void this.play();
  }

  /** Starts speaking the pieces next in line that aren't being spoken yet. */
  private readyAhead(): void {
    const speak = this.options.service.speak;
    if (!speak) return;
    const reading = `${this.session}-${this.cuts}`;
    for (const piece of this.pieces.slice(0, LOOKAHEAD + 1)) piece.wav ??= speak(piece.text, reading);
  }

  private async play(): Promise<void> {
    const session = this.session;
    const cuts = this.cuts;
    this.playing = true;
    this.update();
    try {
      while (this.pieces.length && session === this.session && cuts === this.cuts) {
        this.readyAhead();
        const wav = await this.pieces[0]!.wav!;
        if (session !== this.session || cuts !== this.cuts) return;
        await this.options.output.play(wav);
        if (session !== this.session || cuts !== this.cuts) return;
        this.pieces.shift();
      }
    } catch (err) {
      if (session !== this.session || cuts !== this.cuts) return;
      // Carry on without speaking: the replies are still on screen.
      this.remember("");
      this.speaks = false;
      this.pieces = [];
      this.options.onError(err, false);
    } finally {
      if (session === this.session && cuts === this.cuts) {
        this.playing = false;
        this.update();
      }
    }
  }

  /** Stops the audio and drops what was waiting to be said. */
  private cutOff(): void {
    this.cuts++;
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
        this.interrupt();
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
        if (/^(more|go on|details|read it all)[.!?…]*$/i.test(text.trim()) && this.more()) continue;
        this.remember("");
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
      // What was heard before it, and held for what followed, isn't sent on its own: without the rest
      // it could say something else ("merge it" without "once CI passes"). It's given back instead.
      const held = this.unsent;
      const message = err instanceof Error ? err.message : String(err);
      this.fail(held ? new Error(`${message} What you said before that wasn't sent: "${held}"`) : err);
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
      : this.pendingBrief || this.awaiting || this.busy ? "thinking"
      : "listening",
    );
  }

  private set(status: ConversationStatus): void {
    if (status === this.current) return;
    this.current = status;
    this.options.onStatus(status);
  }
}

/**
 * Streamed markdown with the bold or inline code its last paragraph has left open closed, as it
 * will be: until then markdown leaves the markers in as text, and the piece would change once
 * they're closed. Left alone inside a code block.
 */
function closeOpen(markdown: string): string {
  if ((markdown.match(/^ {0,3}(?:```|~~~)/gm) ?? []).length % 2) return markdown;
  // A closing marker after a space doesn't close anything.
  markdown = markdown.trimEnd();
  const paragraph = markdown.slice(markdown.lastIndexOf("\n\n") + 1);
  const ticks = (paragraph.match(/`/g) ?? []).length % 2 ? "`" : "";
  const bold = ((ticks ? paragraph.slice(0, paragraph.lastIndexOf("`")) : paragraph).replace(/`[^`]*`/g, "").match(/\*\*|__/g) ?? []);
  return markdown + ticks + (bold.length % 2 ? bold.at(-1)! : "");
}
