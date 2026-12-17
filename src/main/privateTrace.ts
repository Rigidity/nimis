// Owned by the main process for the app lifetime, across backend replacement.
// Only a completed recording releases the reservation. A failed or interrupted
// recording may still be active. Private data may outlive the dialog in the
// shared renderer, a pending send or cleanup, so private access is one-way.
export type TraceStep = "private" | "record" | "finished";

export function privateTraceGuard() {
  let state: "idle" | "recording" | "private" = "idle";
  return (step: TraceStep) => {
    if (step === "private") {
      if (state === "recording") throw new Error("Performance recording in progress. If it failed, restart Nimis before opening Private.");
      state = "private";
    } else if (step === "record" && state === "idle") {
      state = "recording";
    } else if (step === "finished" && state === "recording") {
      state = "idle";
    } else {
      throw new Error("Performance recording unavailable. After using Private, restart Nimis to record a trace.");
    }
  };
}
