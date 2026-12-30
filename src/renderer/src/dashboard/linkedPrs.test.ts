import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DesktopState } from "@shared/desktop";
import { phoneBack } from "../phoneBack";
import { LinkedRow, linkedPrs } from "./LinkedPrs";

const peer = { name: "Studio", device: "abcdef12", trustId: "trust", online: true,
  readyPrs: [{ ref: "octo/demo#3", below: 2, threadId: "worker", title: "Add receipts", noChecks: true, reviewRequired: true }] } as DesktopState;

it("labels ready PRs once, including on the phone without a directory", () => {
  const { rows } = linkedPrs([peer, peer], false);
  expect(rows).toHaveLength(1);
  const html = renderToStaticMarkup(createElement(LinkedRow, { item: rows[0], open: true, onToggle: () => {} }));
  expect(html).toContain("Studio · abcdef12 · octo/demo#3 · Merge after #2");
  expect(html).toContain("https://github.com/octo/demo/pull/3");
  expect(html).toContain("no checks · review required");
  expect(html).toContain("The agent’s note isn’t shared. Open the PR on GitHub for details.");
  const same = { ...peer, readyPrs: [{ ...peer.readyPrs![0], ref: "Octo/Demo#03" }] };
  expect(linkedPrs([peer, same], false).rows).toEqual(rows);
  expect(phoneBack({ kind: "peer", from: "dashboard" }).to).toBe("dashboard");
});

it("never presents a stale, unavailable or unsupported list as current", () => {
  for (const [change, failed, reason] of [[{ online: false }, false, "offline"], [{}, true, "refresh"],
    [{ readyPrs: undefined }, false, "update Nimis"], [{ peerSharing: "off" }, false, "sharing off"]] as const) {
    const list = linkedPrs([{ ...peer, readyBases: ["octo/demo#2"], ...change }], failed);
    expect(list.bases.size).toBe(0);
    expect(list.rows).toEqual([]);
    expect(list.missing).toEqual([expect.stringContaining(reason)]);
  }
});
