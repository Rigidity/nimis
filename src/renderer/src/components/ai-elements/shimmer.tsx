"use client";

import { cn } from "@/lib/utils";
import { type CSSProperties, type ElementType, memo } from "react";

export type TextShimmerProps = {
  children: string;
  as?: ElementType;
  className?: string;
  /** Seconds per sweep. */
  duration?: number;
  spread?: number;
};

// Adapted for nimis. The AI Elements original animated background-position from JavaScript with
// motion, and called motion.create() during render, so every re-render made a new component type
// that remounted the element and restarted its animation.
//
// The sweep is a band of the background color passing over muted text. Drawing it as a moving
// background (clipped to the text) repainted the text on the main thread every frame, which with a
// few threads working left the window dropping frames. So the band is built from transforms alone,
// which the compositor runs without the main thread: the text is drawn once in the muted color, and
// over it a copy in the background color shows through a soft-edged mask. The mask's element
// (`sweep`) slides across while the copy inside it (`hold`) slides back by the same amount, so the
// copy stays exactly over the text while the band moves.
const ShimmerComponent = ({ children, as: Component = "p", className, duration = 2, spread = 2 }: TextShimmerProps) => (
  <Component
    className={cn("relative inline-block text-muted-foreground", className)}
    style={
      {
        "--spread": `${(children?.length ?? 0) * spread}px`,
        "--shimmer-duration": `${duration}s`,
        // A step every 100 ms, like the app's other ongoing animations (see animationSync.ts).
        "--shimmer-steps": `steps(${Math.max(1, Math.round(duration * 10))})`,
      } as CSSProperties
    }
  >
    {children}
    <span aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden [text-overflow:inherit] motion-reduce:hidden">
      <span className="absolute inset-0 animate-shimmer-sweep [mask-image:linear-gradient(90deg,#0000_calc(50%-var(--spread)),#000_50%,#0000_calc(50%+var(--spread)))] [text-overflow:inherit]">
        <span className="absolute inset-0 animate-shimmer-hold overflow-hidden text-background [text-overflow:inherit]">{children}</span>
      </span>
    </span>
  </Component>
);

export const Shimmer = memo(ShimmerComponent);
