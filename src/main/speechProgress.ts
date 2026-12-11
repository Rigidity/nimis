// Telling a model download from a model read from disk, in transformers.js's progress events (see
// speechWorker.ts). Both send "progress" for each file as it's read (in pieces, for a big one) and a
// running "progress_total". A download is written to a temporary file and renamed into the cache once
// it's complete, so a file whose progress arrives while it isn't in the cache yet is being downloaded.

/** The parts of transformers.js's progress events this reads. */
export interface ProgressEvent {
  status: string;
  /** The model's repository. */
  name?: string;
  file?: string;
  loaded?: number;
  total?: number;
}

/**
 * A progress_callback for transformers.js that calls `report` with the bytes loaded so far, once per
 * whole percent, from when a file turns out to need downloading. `cached(name, file)` says whether a
 * file is in the cache.
 */
export function downloadReporter(cached: (name: string, file: string) => boolean, report: (loaded: number, total: number) => void): (event: ProgressEvent) => void {
  let downloading = false;
  let lastPercent = -1;
  return ({ status, name, file, loaded, total }) => {
    if (status === "progress" && name && file && !downloading && !cached(name, file)) downloading = true;
    if (status !== "progress_total" || !downloading || loaded === undefined || !total) return;
    const percent = Math.floor((loaded / total) * 100);
    if (percent === lastPercent) return;
    lastPercent = percent;
    report(loaded, total);
  };
}
