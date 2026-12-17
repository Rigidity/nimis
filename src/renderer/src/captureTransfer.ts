import type { CaptureDestination, CapturePayload, CaptureResult } from "@shared/captureDestination";
import type { NimisApi } from "@shared/types";

// Encode inline images locally first. No staged uploads or audio on the eligibility call.
export async function transferCapture(
  api: Pick<NimisApi, "capture">,
  { assistantId, scopeId }: CaptureDestination,
  payload: CapturePayload,
  active: () => boolean,
): Promise<CaptureResult> {
  const target = { assistantId, scopeId };
  if (!active() || !(await api.capture({ op: "check", operation: payload.op, target })).ok || !active()) return { ok: false };
  return api.capture({ ...payload, target });
}
