/** Brings `target` to the top of `list`, below its scroll margin. Unlike scrollIntoView, it scrolls nothing around the list. */
export function scrollToStart(list: Element, target: Element): void {
  const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
  list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop - margin;
}
