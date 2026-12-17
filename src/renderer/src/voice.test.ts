import { describe, expect, it } from "vitest";
import { allowDictation, allowPrivateDialog, voiceBusyMarker, claimDictation, dictating, releaseDictation, formatElapsed, insertTranscript, isSilent, isVoiceShortcut, releasesVoiceShortcut, speechProgressText } from "./voice";

const key = (over: Partial<Parameters<typeof isVoiceShortcut>[0]>) => ({
  key: " ",
  code: "Space",
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: false,
  ...over,
});

describe("isVoiceShortcut", () => {
  it("is ⌘⇧Space on a Mac", () => {
    expect(isVoiceShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isVoiceShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: true, code: "KeyM", key: "m" }), true)).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: true, isComposing: true }), true)).toBe(false);
  });

  it("is Ctrl+Shift+Space elsewhere", () => {
    expect(isVoiceShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isVoiceShortcut(key({ metaKey: true }), false)).toBe(false);
  });

  it("is let go of by its Space or either modifier", () => {
    expect(releasesVoiceShortcut({ key: " ", code: "Space" }, true)).toBe(true);
    expect(releasesVoiceShortcut({ key: "Meta", code: "MetaLeft" }, true)).toBe(true);
    expect(releasesVoiceShortcut({ key: "Shift", code: "ShiftLeft" }, true)).toBe(true);
    expect(releasesVoiceShortcut({ key: "Control", code: "ControlLeft" }, true)).toBe(false);
    expect(releasesVoiceShortcut({ key: "Control", code: "ControlLeft" }, false)).toBe(true);
    expect(releasesVoiceShortcut({ key: "a", code: "KeyA" }, true)).toBe(false);
  });
});

describe("insertTranscript", () => {
  it("fills an empty draft", () => {
    expect(insertTranscript("", 0, 0, "Fix the test.")).toEqual({ value: "Fix the test.", caret: 13 });
  });

  it("adds to the end with a space between", () => {
    expect(insertTranscript("Look at this.", 13, 13, "Then fix it.")).toEqual({ value: "Look at this. Then fix it.", caret: 26 });
    expect(insertTranscript("Look at this. ", 14, 14, "Then fix it.")).toEqual({ value: "Look at this. Then fix it.", caret: 26 });
  });

  it("goes in at the caret, spaced from the words on both sides", () => {
    expect(insertTranscript("one three", 3, 3, "two")).toEqual({ value: "one two three", caret: 7 });
    expect(insertTranscript("onethree", 3, 3, "two")).toEqual({ value: "one two three", caret: 7 });
  });

  it("doesn't put a space before punctuation that follows", () => {
    expect(insertTranscript("Say ., please", 4, 4, "hello")).toEqual({ value: "Say hello., please", caret: 9 });
  });

  it("replaces a selection", () => {
    expect(insertTranscript("fix the old thing now", 8, 17, "new idea")).toEqual({ value: "fix the new idea now", caret: 16 });
  });
});

describe("isSilent", () => {
  it("tells silence and hum from speech", () => {
    expect(isSilent(new Float32Array(16_000))).toBe(true);
    expect(isSilent(new Float32Array(16_000).fill(0.005))).toBe(true);
    expect(isSilent(new Float32Array(16_000).map((_, i) => 0.2 * Math.sin(i / 5)))).toBe(false);
  });
});

describe("speechProgressText", () => {
  it("says how the model is coming along, and nothing once it's ready", () => {
    expect(speechProgressText({ status: "downloading", model: "base.en", loaded: 38_500_000, total: 77_000_000 })).toBe(
      "Downloading model, 50% of 77 MB…",
    );
    expect(speechProgressText({ status: "loading", model: "base.en" })).toBe("Loading model…");
    expect(speechProgressText({ status: "ready", model: "base.en" })).toBeNull();
    expect(speechProgressText({ status: "idle" })).toBeNull();
    expect(speechProgressText({ status: "failed", model: "base.en", error: "x" })).toBe("Model didn't load");
  });
});

describe("formatElapsed", () => {
  it("reads as minutes and seconds", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(7_900)).toBe("0:07");
    expect(formatElapsed(125_000)).toBe("2:05");
  });
});

it("blocks capture during composer startup and recording, including late cleanup after cancellation", () => {
  const composer = {};
  const capture = {};
  expect(claimDictation(composer)).toBe(true);
  expect(dictating()).toBe(true);
  expect(claimDictation(capture)).toBe(false);
  releaseDictation(composer);
  expect(dictating()).toBe(false);
  expect(claimDictation(capture)).toBe(true);
  releaseDictation(composer);
  expect(claimDictation(composer)).toBe(false);
  releaseDictation(capture);
  expect(dictating()).toBe(false);
});

describe("private text and ordinary voice input", () => {
  const page = (attribute?: string) => ({
    querySelector: (selector: string) => attribute && selector.includes(attribute) ? {} : null,
  }) as Pick<Document, "querySelector">;

  it("keeps dictation off while private text entry is open and permits it after closing", () => {
    expect(allowDictation(page("[data-private-threads]"))).toBe(false);
    expect(allowDictation(page("[role=alertdialog]"))).toBe(false);
    expect(allowDictation(page())).toBe(true);
  });

  it("refuses private entry throughout dictation and hands-free conversation", () => {
    for (const phase of ["starting", "recording", "transcribing"] as const) {
      expect(voiceBusyMarker(phase)).toBe("");
      expect(allowPrivateDialog(null, page("[data-voice-busy]"))).toBe(false);
    }
    expect(voiceBusyMarker("idle")).toBeUndefined();
    expect(allowPrivateDialog("active", page())).toBe(false);
    expect(allowPrivateDialog(null, page("[data-quick-capture]"))).toBe(false);
    const pending = {};
    expect(claimDictation(pending)).toBe(true);
    try {
      expect(allowPrivateDialog(null, page())).toBe(false);
    } finally {
      releaseDictation(pending);
    }
    expect(allowPrivateDialog(null, page())).toBe(true);
  });
});
