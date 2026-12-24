import { expect, it, vi } from "vitest";
import { LeftOutOutput } from "./LeftOutOutput";

// Runs the component's own effect and state, one render at a time.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0, mounted: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect(effect: () => void, deps?: unknown[]) {
    // Without a list React would run it after every render.
    if (!hooks.mounted || !deps) effect();
    expect(deps ?? []).toEqual([]);
    hooks.mounted = true;
  },
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!hooks.mounted) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => void (hooks.values[i] = value)];
  },
}));

const settle = () => new Promise((r) => setTimeout(r, 0));

it("fetches an open card's output, says why it couldn't, and tries again when asked", async () => {
  const answers: { resolve: () => void; reject: (err: Error) => void }[] = [];
  const load = vi.fn(() => new Promise<void>((resolve, reject) => answers.push({ resolve, reject })));
  /** What it shows now, and its failure's props. */
  const show = () => {
    hooks.index = 0;
    const { children } = LeftOutOutput({ load }).props;
    return { text: children.props.text ?? children.props.children, retry: children.props.retry as (() => void) | undefined };
  };
  expect(show().text).toBe("Loading output…");
  expect(load).toHaveBeenCalledOnce();
  answers[0].reject(new Error("Offline."));
  await settle();
  expect(show().text).toBe("Couldn't load this output. Offline.");
  show().retry!();
  // Can't be asked again meanwhile.
  expect(show()).toEqual({ text: "Couldn't load this output. Offline.", retry: undefined });
  answers[1].reject(new Error("Still offline."));
  await settle();
  expect(show().text).toBe("Couldn't load this output. Still offline.");
  show().retry!();
  answers[2].resolve();
  await settle();
  show();
  expect(load).toHaveBeenCalledTimes(3);
});
