import { afterEach, expect, it, vi } from "vitest";

const error = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error } }));

import { showError, UNREACHABLE } from "./errors";

afterEach(() => error.mockClear());

it("shows one toast for an outage, and one for each other error", () => {
  showError(new Error(UNREACHABLE));
  showError(new Error("Denied"));
  expect(error.mock.calls).toEqual([
    [UNREACHABLE, { id: "unreachable" }],
    ["Denied", undefined],
  ]);
});
