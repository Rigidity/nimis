// The sticky header's screen position is the target. Its article gives the
// unpinned position, including when scrolled partway through a long diff.
export function reviewAnchor(list: HTMLElement, article?: HTMLElement) {
  const content = list.firstElementChild as HTMLElement;
  const top = list.getBoundingClientRect().top;
  const row = article ?? Array.from(list.querySelectorAll("article")).find(
    (item) => !item.hidden && item.getBoundingClientRect().bottom > top,
  );
  if (!row) return;
  const offset = Math.max(0, row.getBoundingClientRect().top - top);
  return () => {
    content.style.minHeight = "";
    if (!list.contains(row) || row.hidden) return;
    const target = list.scrollTop + row.getBoundingClientRect().top - top - offset;
    // Near the end, the shorter list may have too little scroll range to
    // keep the header in place. Leave just enough room until content loads.
    if (target + list.clientHeight > list.scrollHeight) {
      content.style.minHeight = Math.ceil(target + list.clientHeight) + "px";
    }
    list.scrollTop = target;
    return content.style.minHeight ? row : undefined;
  };
}
