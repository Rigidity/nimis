import { describe, expect, it } from "vitest";
import { phoneBack } from "./phoneBack";

describe("phoneBack", () => {
  it("goes from a section of Settings to the list of sections, by button or swipe", () => {
    expect(phoneBack({ kind: "settings", section: "notifications" })).toEqual({ label: "Settings", to: "settings", swipe: true });
  });

  it("goes from the list of sections to the sidebar, by button only", () => {
    expect(phoneBack({ kind: "settings" })).toEqual({ label: "Threads", to: "sidebar", swipe: false });
  });

  it("goes from a thread to the sidebar, by button or swipe", () => {
    expect(phoneBack({ kind: "thread" })).toEqual({ label: "Threads", to: "sidebar", swipe: true });
    expect(phoneBack({ kind: "peer", create: false })).toEqual({ label: "Threads", to: "sidebar", swipe: true });
  });

  it("goes from a thread opened from the dashboard back to it, and from there to the sidebar", () => {
    expect(phoneBack({ kind: "thread", from: "dashboard" })).toEqual({ label: "Dashboard", to: "dashboard", swipe: true });
    expect(phoneBack({ kind: "dashboard" })).toEqual({ label: "Threads", to: "sidebar", swipe: true });
  });

  it("goes from other forms to the sidebar, by button only", () => {
    expect(phoneBack({ kind: "peer", create: true })).toEqual({ label: "Threads", to: "sidebar", swipe: false });
    for (const kind of ["new-thread", "project-settings", "schedules", "usage-history"]) {
      expect(phoneBack({ kind })).toEqual({ label: "Threads", to: "sidebar", swipe: false });
    }
  });
});

it("returns from local and linked builds to the queue, then to the sidebar", () => {
  for (const kind of ["thread", "peer"]) {
    expect(phoneBack({ kind, from: "build-slots" })).toEqual({ label: "Build slots", to: "build-slots", swipe: true });
  }
  expect(phoneBack({ kind: "build-slots" })).toEqual({ label: "Threads", to: "sidebar", swipe: true });
});
