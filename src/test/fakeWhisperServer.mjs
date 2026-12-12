// A stand-in for whisper.cpp's whisper-server in speech.test.ts: takes the same arguments and answers
// the same requests, without a model. `--mode` (put first by the test) changes how it behaves:
//   ok      answers once listening; each transcription says what it was given
//   slow    takes half a second to start and to transcribe
//   crash   says why on stderr and exits with code 3 before listening
//   broken  starts, but every transcription fails with a 500
//   invalid starts, but answers every transcription with a plain-text 400, as the real one does for audio it can't read
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    mode: { type: "string", default: "ok" },
    model: { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    language: { type: "string" },
    "no-timestamps": { type: "boolean" },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (args.mode === "crash") {
  process.stderr.write("whisper_init_from_file: failed to load model\n");
  process.exit(3);
}
// The model file is what the test's download server sent: its first line names it.
const model = readFileSync(args.model, "utf8").split("\n")[0];
if (args.mode === "slow") await sleep(500);

createServer(async (req, res) => {
  if (req.method === "GET") return res.end("whisper-server");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const form = await new Request("http://x", { method: "POST", headers: req.headers, body: Buffer.concat(chunks) }).formData();
  if (args.mode === "slow") await sleep(500);
  res.setHeader("content-type", "application/json");
  if (args.mode === "invalid") {
    res.setHeader("content-type", "text/plain");
    res.statusCode = 400;
    return res.end("Invalid request");
  }
  if (args.mode === "broken") {
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "failed to process audio" }));
  }
  const wav = Buffer.from(await form.get("file").arrayBuffer());
  const samples = (wav.length - 44) / 2;
  const prompt = form.get("prompt") ?? "";
  res.end(JSON.stringify({ text: ` ${model} (${args.language}) heard ${samples} samples, prompted with "${prompt}"\n` }));
}).listen(Number(args.port), args.host);
