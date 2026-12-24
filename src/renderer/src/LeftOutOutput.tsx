import { useEffect, useState } from "react";
import { errorText } from "./errors";
import { LoadFailure } from "./LoadFailure";

/** In an open tool card, in place of output the thread was loaded without: fetches it. `load` puts it in the timeline, which then shows it. */
export function LeftOutOutput({ load }: { load: () => Promise<void> }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const start = () => {
    setLoading(true);
    void load().catch((err) => setFailed(errorText(err))).finally(() => setLoading(false));
  };
  useEffect(start, []);
  return (
    <div className="px-3 py-3 text-sm">
      {failed === null ? <p role="status" className="text-muted-foreground">Loading output…</p>
        : <LoadFailure text={`Couldn't load this output. ${failed}`} retry={loading ? undefined : start} />}
    </div>
  );
}
