import { setTimeout as sleep } from "node:timers/promises";
import type { SideAsker } from "../main/sideChat";

/**
 * Stands in for a side chat's copy of the session (see src/main/sideChat.ts): looks at README.md, then
 * writes an answer that quotes the question. "slow" in the question takes about 8 seconds, and "fail"
 * ends in an error.
 */
export function fakeAskSide(timeScale = 1): SideAsker {
  return async ({ prompt, cwd }, { signal, onEvent }) => {
    const question = prompt.slice(prompt.lastIndexOf("Side question: ") + "Side question: ".length);
    const wait = (ms: number) => sleep(ms * timeScale, undefined, { signal });
    await wait(400);
    onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "tool", id: "read", name: "Read", input: { file_path: `${cwd}/README.md` } }] } });
    await wait(question.includes("slow") ? 8000 : 600);
    if (question.includes("fail")) throw new Error("The fake side chat failed.");
    const answer = `You asked: “${question}”\n\nThis answer comes from a copy of the thread, which can read \`README.md\` but not change it.`;
    onEvent({ type: "stream-start", text: true });
    for (const word of answer.split(/(?<= )/)) {
      onEvent({ type: "stream-text", text: word });
      await wait(30);
    }
    onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: answer }] } });
    onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 1000, turns: 1, sessionCostUsd: 0.01, turnCostUsd: 0.01 } });
  };
}
