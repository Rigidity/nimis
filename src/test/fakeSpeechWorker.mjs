// A stand-in for src/main/speechWorker.ts in speech.test.ts: the same messages, without a model.
// What it does depends on the model named in workerData.repo:
//   "...fail..."   fails to load
//   "...crash..."  exits while transcribing
//   "...cached..." loads with no download (its progress arrives complete at once)
//   "...slow..."   takes half a second per transcription
//   anything else  "downloads" in two steps, then answers with how many samples it heard.

import { parentPort, workerData } from "node:worker_threads";

const { repo } = workerData;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load() {
  await sleep(10);
  if (repo.includes("fail")) throw new Error("no network");
  if (repo.includes("cached")) {
    parentPort.postMessage({ type: "progress", loaded: 100, total: 100 });
  } else {
    parentPort.postMessage({ type: "progress", loaded: 40, total: 100 });
    await sleep(10);
    parentPort.postMessage({ type: "progress", loaded: 100, total: 100 });
  }
}

const ready = load();
ready.then(
  () => parentPort.postMessage({ type: "ready" }),
  (err) => parentPort.postMessage({ type: "load-failed", error: err.message }),
);

parentPort.on("message", async ({ id, pcm }) => {
  try {
    await ready;
  } catch (err) {
    return parentPort.postMessage({ type: "error", id, error: err.message });
  }
  if (repo.includes("crash")) process.exit(3);
  if (repo.includes("slow")) await sleep(500);
  parentPort.postMessage({ type: "result", id, text: `${repo} heard ${pcm.length} samples` });
});
