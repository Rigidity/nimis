/**
 * Puts every CSS animation on one shared phase, so the window changes on the same frames however
 * many of them run.
 *
 * Each frame in which anything on screen changes has to be composited by nimis and then by macOS's
 * WindowServer for the whole window. A smoothly turning spinner changes every frame, 120 times a
 * second. With a spinner per working thread, the shimmer and a pulse or two all moving, the window
 * changed every frame, and on a busy machine WindowServer fell behind: nimis dropped to 13-40 fps
 * and frames of 150-300 ms. So the ongoing animations step instead (on a 100 ms grid: see the
 * steps() in styles.css, ThreadStatusIcon and the shimmer), and this lines their steps up: each
 * starts at the timeline's origin rather than whenever its element appeared, so together they
 * change the window about 10 times a second. Measured in the running app, that brought
 * WindowServer's share for nimis from about 25% to 8%, close to having no animation at all.
 */
export function syncAnimationPhases(root: Document): () => void {
  const onStart = (e: AnimationEvent) => {
    if (e.target instanceof Element) alignAnimations(e.target.getAnimations(), e.animationName);
  };
  // animationstart fires once each CSS animation begins (and again when one restarts), and bubbles.
  root.addEventListener("animationstart", onStart, true);
  return () => root.removeEventListener("animationstart", onStart, true);
}

/** The part of an Animation this needs; an interface so the logic can be tested without a DOM. */
interface AlignableAnimation {
  startTime: CSSNumberish | null;
  playState: AnimationPlayState;
  readonly animationName?: string;
  readonly effect: { getTiming(): { iterations?: number } } | null;
}

/**
 * Starts the named running animations at the document timeline's origin, so their iterations
 * begin together and stepped ones step together. Only ones that repeat forever: a menu's or
 * dialog's opening animation, moved to the origin, would be over before it showed.
 */
export function alignAnimations(animations: readonly AlignableAnimation[], name: string): void {
  for (const a of animations) {
    const endless = a.effect?.getTiming().iterations === Infinity;
    if (endless && a.animationName === name && a.playState === "running" && a.startTime !== 0) a.startTime = 0;
  }
}
