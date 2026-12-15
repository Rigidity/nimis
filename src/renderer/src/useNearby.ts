import { useEffect, useRef, useState } from "react";

/** Keep the last off-screen size available for a placeholder to preserve scroll position. */
export function useNearby<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T>(null);
  const [view, setView] = useState<{ near: boolean; previous?: { width: number; height: number } }>({ near: false });
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      setView((current) => {
        const near = entry.isIntersecting;
        if (near === current.near) return current;
        const { width, height } = entry.boundingClientRect;
        return near || !width || !height ? { near } : { near, previous: { width, height } };
      });
    }, { rootMargin: "600px" });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return { ref, ...view };
}
