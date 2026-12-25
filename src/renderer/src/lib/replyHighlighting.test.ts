import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodeHighlighterPlugin, PluginConfig } from "streamdown";
import { expect, it, vi } from "vitest";
import type { Appearance } from "@/appearance";
import { SHIKI_COLORS } from "@/codeColors";
import { MessageResponse } from "@/components/ai-elements/message";

// Static markup never runs the effect that highlights, so this looks at what the reply hands Streamdown.
const seen = vi.hoisted(() => ({ appearance: null as unknown, plugins: undefined as unknown }));
vi.mock("@/appearance", async (original) => ({ ...(await original<object>()), useAppearance: () => seen.appearance }));
vi.mock("streamdown", async (original) => ({ ...(await original<object>()), Streamdown: ({ plugins }: { plugins: unknown }) => ((seen.plugins = plugins), null) }));

it.each(["light", "dark"] as const)("a reply's code is highlighted in the theme shown: %s", async (mode) => {
  seen.appearance = { mode, derived: null, image: null } satisfies Appearance;
  renderToStaticMarkup(createElement(MessageResponse, null, "```ts\nconst a = 1;\n```"));
  const plugin = (seen.plugins as PluginConfig).code as CodeHighlighterPlugin;
  const { tokens } = await new Promise<{ tokens: { content: string; color?: string }[][] }>((resolve) => plugin.highlight({ code: "const a = 1;", language: "ts", themes: plugin.getThemes() }, resolve));
  expect(tokens[0][0]).toMatchObject({ content: "const", color: expect.stringMatching(new RegExp(SHIKI_COLORS[mode].keyword[0], "i")) });
});
