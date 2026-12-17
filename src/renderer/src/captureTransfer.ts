import type { CaptureDestination, CaptureRequest, CaptureResult } from "@shared/captureDestination";
import type { NimisApi } from "@shared/types";

type Payload = Extract<CaptureRequest, { op: "send" | "transcribe" }>;

// Encode inline images locally first. No staged uploads or audio on the eligibility call.
export async function transferCapture(
  api: Pick<NimisApi, "capture">,
  { assistantId, scopeId }: CaptureDestination,
  payload: Omit<Extract<Payload, { op: "send" }>, "target"> | Omit<Extract<Payload, { op: "transcribe" }>, "target">,
  active: () => boolean,
): Promise<CaptureResult> {
  const target = { assistantId, scopeId };
  if (!active() || !(await api.capture({ op: "check", target })).ok || !active()) return { ok: false };
  return api.capture({ ...payload, target });
}
