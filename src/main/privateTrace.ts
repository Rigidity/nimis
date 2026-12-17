import { TRACE_IN_PROGRESS } from "@shared/privateThreads";

// One guard in main survives backend replacement. Only confirmed cleanup
// releases a recording. Access to private data is one-way until app exit:
// closing the shared dialog cannot prove a pending send or renderer is clear.
export type TraceStep = "private" | "record" | "finished";

export class PrivateTraceGuard {
  private state: "idle" | "recording" | "private" = "idle";

  get recording() { return this.state === "recording"; }

  step(step: TraceStep, incognitoBusy = false) {
    if (step === "private") {
      if (this.recording) throw new Error(TRACE_IN_PROGRESS);
      this.state = "private";
    } else if (step === "record" && this.state === "idle" && !incognitoBusy) {
      this.state = "recording";
    } else if (step === "finished" && this.recording) {
      this.state = "idle";
    } else {
      throw new Error("Performance recording unavailable. Try again later or restart Nimis.");
    }
  }
}
