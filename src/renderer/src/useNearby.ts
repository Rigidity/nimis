import { useEffect, useRef, useState } from "react";

/** Keep the last off-screen size available for a placeholder to preserve scroll position. */
export function useNearby<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T>(null);
  const [near, set] = useState(false);
  const [previous, setPrevious] = useState<{ width: number; height: number }>();
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      set(entry.isIntersecting);
      const { width, height } = entry.boundingClientRect;
      if (!entry.isIntersecting && width && height) setPrevious({ width, height });
    }, { rootMargin: "600px" });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return { ref, near, previous };
}
