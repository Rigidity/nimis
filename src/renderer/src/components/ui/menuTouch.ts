// Radix unlocks the page on outside pointerdown. Mobile browsers hit-test again
// for the compatibility mouse events after touchend, now over a live control.
// Cancel that default action, even if the menu unmounts before the finger lifts.
export function consumeMenuTouch(event: PointerEvent) {
  if (event.pointerType !== "touch" || !event.isPrimary) return
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const clear = () => controller.abort()
  document.addEventListener("touchend", (end) => {
    clear()
    if (!end.touches.length) end.preventDefault()
  }, { ...options, passive: false })
  document.addEventListener("touchcancel", clear, options)
  document.addEventListener("pointerdown", clear, options)
}

export function dismissMenuTouch(event: { detail: { originalEvent: PointerEvent } }) {
  consumeMenuTouch(event.detail.originalEvent)
}
