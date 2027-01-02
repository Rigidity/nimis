import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import * as toolImages from "../ToolImages";
import type { Outcome } from "./notes";
import { OutcomeDetails } from "./Outcomes";

it("shows a result's image in its details, except where Things to try has it on the row", () => {
  const url = vi.spyOn(toolImages, "useImageUrl").mockReturnValue("data:image/png;base64,AAAA");
  const item = { id: "a", body: { kind: "outcome", title: "Toolbars compared", text: "Blue reads best.", choices: [] }, state: "open", threadId: "t", projectId: "p", updatedAt: 1,
    images: [{ file: "blue.png", alt: "The blue toolbar", option: null }] } as unknown as Outcome;
  const draw = (props: object = {}) => renderToStaticMarkup(createElement(OutcomeDetails, { item, thread: { id: "t", links: [] } as unknown as Thread, context: { repoOf: () => null } as never, ...props }));
  try {
    expect(draw()).toContain('aria-label="Enlarge image: The blue toolbar"');
    expect(draw()).toMatch(/<img [^>]*alt="The blue toolbar"[^>]*max-sm:w-full/);
    expect(draw({ preview: true })).not.toContain("The blue toolbar");
    expect(draw({ item: { ...item, images: undefined } })).not.toContain("<img");
    url.mockReturnValue(null);
    expect(draw()).toContain("Image unavailable. The blue toolbar");
    expect(draw({ preview: true })).toContain("Image unavailable. The blue toolbar");
  } finally {
    url.mockRestore();
  }
});
