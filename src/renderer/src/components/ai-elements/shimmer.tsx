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

// Adapted for nimis: the AI Elements original animated background-position from JavaScript with
// motion, and called motion.create() during render, so every re-render made a new component type
// that remounted the element and restarted its animation. This is the same sweep as a CSS
// animation (animate-shimmer in styles.css).
const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = 2,
  spread = 2,
}: TextShimmerProps) => (
  <Component
    className={cn(
      "relative inline-block animate-shimmer bg-[length:250%_100%,auto] bg-clip-text text-transparent motion-reduce:animate-none",
      "[--bg:linear-gradient(90deg,#0000_calc(50%-var(--spread)),var(--color-background),#0000_calc(50%+var(--spread)))] [background-repeat:no-repeat,padding-box]",
      className
    )}
    style={
      {
        "--spread": `${(children?.length ?? 0) * spread}px`,
        "--shimmer-duration": `${duration}s`,
        backgroundImage:
          "var(--bg), linear-gradient(var(--color-muted-foreground), var(--color-muted-foreground))",
      } as CSSProperties
    }
  >
    {children}
  </Component>
);

export const Shimmer = memo(ShimmerComponent);
