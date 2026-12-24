import { useEffect } from "react";
import { toast } from "sonner";
import type { RelaunchInfo } from "@shared/types";

const NOTICE = "failed-update";
/** The failed update whose notice was dismissed here, by when Nimis started again after it. */
const SEEN = "nimis.failedUpdateSeen";

/** Shows that an update failed, until it's dismissed in this window or browser, or another update works. */
export function showFailedUpdate(info: RelaunchInfo | null, storage: Pick<Storage, "getItem" | "setItem"> = localStorage): void {
  const at = info?.fellBackAt;
  if (!at || storage.getItem(SEEN) === String(at)) return void toast.dismiss(NOTICE);
  const seen = () => {
    try {
      storage.setItem(SEEN, String(at));
    } catch {
      // It shows again when the page is next loaded.
    }
  };
  toast.warning("The update failed. Nimis is running the previous version.", {
    id: NOTICE,
    duration: Infinity,
    cancel: { label: "Dismiss", onClick: seen },
    // Swiped away.
    onDismiss: seen,
  });
}

/** Asks again when a page comes back to a Nimis that may have been relaunched meanwhile. */
export function useFailedUpdateNotice(): void {
  useEffect(() => {
    let current = true;
    const ask = async () => {
      const info = await window.nimis.relaunchInfo().catch(() => undefined);
      if (current && info !== undefined) showFailedUpdate(info);
    };
    void ask();
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") void ask();
    });
    return () => {
      current = false;
      off();
    };
  }, []);
}
