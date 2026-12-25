// How ```mermaid blocks in replies are drawn. Streamdown has the block, with its copy, download and
// fullscreen buttons; this gives it Mermaid, the theme and what to show when drawing fails.

import type { MermaidConfig } from "mermaid";
import type { DiagramPlugin, MermaidErrorComponentProps, MermaidOptions } from "streamdown";
import type { PaletteMode } from "@shared/theme";

/**
 * A drawing that can't reach outside itself. Mermaid's strictest level still leaves relative addresses on links
 * and images, which would load from Nimis itself or, when clicked, leave the app. And class names from the
 * diagram, such as `hidden`, could be ones the app styles. Mermaid styles only the two it hides for reduced motion.
 */
function contained(svg: string): string {
  // Mermaid escapes < and > in text and attributes, so these are only ever its own tags.
  return svg.replace(/<[a-z][^>]*>/gi, (tag) => tag.replace(/\s(?:class="(?!edge-step-(?:dot|highlight)")|(?:xlink:)?href=")[^"]*"/g, ""));
}

/** Whether text still being written ends inside a diagram, which can't be judged yet. */
export const endsInDiagram = (text: string): boolean => /^ *```mermaid\b(?![^]*\n *```)/m.test(text);

/** The longest side Chrome can still make a PNG of (65,535 pixels), at the five times Streamdown draws it. */
const LONGEST_SIDE = 13_000;

export const MERMAID_PLUGIN: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid: (config) => ({
    initialize() {},
    async render(id, source) {
      // Only once a reply has a diagram, since the library is large.
      const { default: mermaid } = await import("mermaid");
      const { svg, width, height } = await mermaid.render(id, source, {
        config: {
          ...config,
          // No scripts, and nothing loaded from the web, whatever the setting for images in replies.
          securityLevel: "stricter",
          // A diagram's own theme could be unreadable on this one. Colors it gives single shapes stay.
          secure: ["theme", "themeVariables"],
        } as MermaidConfig,
      });
      // At its own size, or a PNG of a wide one would come out tiny.
      const scale = Math.min(1, LONGEST_SIDE / Math.max(width, height));
      return { svg: contained(svg).replace(' width="100%"', ` width="${width * scale}" height="${height * scale}"`) };
    },
  }),
};

/** A diagram that can't be drawn, as the source it would otherwise have been. */
function DiagramSource({ chart }: MermaidErrorComponentProps) {
  return (
    <div className="p-3 text-xs">
      <p className="mb-2 text-muted-foreground">Couldn’t draw this diagram. Its source:</p>
      <pre className="max-h-100 overflow-auto font-mono">{chart}</pre>
    </div>
  );
}

/** Constants, since Streamdown draws every diagram again when they change. styles.css sets the background. */
export const MERMAID_OPTIONS: Record<PaletteMode, MermaidOptions> = {
  light: { config: { theme: "default" }, errorComponent: DiagramSource },
  dark: { config: { theme: "dark" }, errorComponent: DiagramSource },
};
