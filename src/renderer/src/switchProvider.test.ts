import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { existingAccount } from "@shared/accounts";
import type { Settings, Thread } from "@shared/types";
import { accessDescription } from "./accessDescription";
import { SwitchProviderView } from "./SwitchProvider";

// The dialog's portal doesn't render on the server.
vi.mock("@/components/ui/dialog", () => {
  const plain = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return { Dialog: plain, DialogContent: plain, DialogDescription: plain, DialogFooter: plain, DialogTitle: plain };
});

// Selects only show their value in a browser.
vi.mock("./FormParts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./FormParts")>(),
  ModelSelect: ({ value, providers }: { value: string; providers: string[] }) => createElement("i", null, `Model: ${value} from ${providers.join()}`),
  EffortSelect: ({ value }: { value: string }) => createElement("i", null, `Effort: ${value}`),
}));

const view = (over: Partial<Parameters<typeof SwitchProviderView>[0]> = {}) => renderToStaticMarkup(createElement(SwitchProviderView, {
  thread: { permissionMode: "auto", effort: "high", listeningPorts: [3000] } as unknown as Thread, to: "codex", settings: { bypassAsks: "ask" } as unknown as Settings,
  preview: { model: "gpt-6-luna", blocked: null }, missing: null, onModel: vi.fn(), onEffort: vi.fn(), queued: 2, error: null, switching: false, onSubmit: vi.fn(), onClose: vi.fn(), ...over,
}));
const confirm = (html: string) => /<button[^>]*>Continue in Codex<\/button>/.exec(html)![0];
const decoded = (html: string) => html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

it("shows what the thread will get before the switch", () => {
  const html = decoded(view());
  expect(html).toContain("Model: gpt-6-luna from codex");
  expect(html).toContain("Effort: high");
  expect(html).toContain(accessDescription("codex", "auto", "ask"));
  expect(html).toContain("2 messages stay queued");
  expect(html).toContain("port 3000");
  expect(html).not.toContain('role="alert"');
  expect(confirm(html)).not.toContain('disabled=""');
  // Which account matters only when there's a choice.
  expect(html).not.toContain("Account");
  const accounts = [existingAccount("codex"), { ...existingAccount("codex"), key: "codex:work" as const, label: "Work" }];
  expect(view({ preview: { model: "gpt-6-luna", blocked: null, account: "codex:work" }, settings: { bypassAsks: "ask", accounts } as unknown as Settings })).toMatch(/Account<\/span><span[^>]*>Work</);
  // What the user picked instead.
  expect(view({ model: "gpt-6-sol", effort: "low" })).toMatch(/Model: gpt-6-sol.*Effort: low/);
});

it("says why it can't switch, and doesn't let it", () => {
  const html = view({ preview: { model: "gpt-6-luna", blocked: "Wait for the turn to finish, or stop it." } });
  expect(html).toMatch(/role="alert".*Wait for the turn to finish/);
  expect(confirm(html)).toContain('disabled=""');
  expect(confirm(view({ preview: null }))).toContain('disabled=""');
  expect(confirm(view({ switching: true }))).toContain('disabled=""');
});

it("says that it's loading, or why it couldn't, and can't switch until it has", () => {
  const loading = view({ preview: null });
  expect(loading).toContain("Loading…");
  expect(confirm(loading)).toContain('disabled=""');
  const failed = decoded(view({ preview: null, missing: { reason: "The database is busy.", retry: vi.fn() } }));
  expect(failed).not.toContain("Loading…");
  expect(failed).toContain("Couldn't check what this thread would run with. The database is busy.");
  expect(failed).toMatch(/<button(?![^>]*disabled="")[^>]*>Try again<\/button>/);
  expect(confirm(failed)).toContain('disabled=""');
});
