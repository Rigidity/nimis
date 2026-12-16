import { afterEach, expect, it, vi } from "vitest";
import { dismissMenuTouch } from "./menuTouch";

afterEach(() => { vi.unstubAllGlobals(); });

it("only consumes the dismissing touch, never the next gesture", () => {
  vi.stubGlobal("document", new EventTarget());
  const outside = (pointerType: string) =>
    dismissMenuTouch({ detail: { originalEvent: { pointerType, isPrimary: true } as PointerEvent } });
  const release = () => document.dispatchEvent(Object.assign(new Event("touchend", { cancelable: true }), { touches: [] }));

  outside("touch");
  expect(release()).toBe(false);
  expect(release()).toBe(true);
  outside("mouse");
  expect(release()).toBe(true);
  for (const type of ["touchcancel", "pointerdown"]) {
    outside("touch");
    document.dispatchEvent(new Event(type));
    expect(release()).toBe(true);
  }
});
