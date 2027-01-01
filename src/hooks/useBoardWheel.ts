import { useEffect, useRef } from 'react';

function canScroll(element: HTMLElement, delta: number) {
  const end = element.scrollHeight - element.clientHeight;
  return end > 0 && (delta > 0 ? element.scrollTop < end - 0.5 : element.scrollTop > 0.5);
}

// A wheel gesture can stay latched to the element where it began, even after
// the pointer moves into a different column. Route by the current hit instead.
function scrollBoard(event: WheelEvent) {
  const { deltaMode, deltaX, deltaY } = event;
  if (event.defaultPrevented || !event.cancelable || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey
    || deltaX || !deltaY || !(event.target instanceof Element)) return;
  // Let the browser accumulate subpixel touchpad input instead of rounding it away.
  if (deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(deltaY) < 1) return;
  const viewport = event.currentTarget as HTMLElement;
  const doc = viewport.ownerDocument;
  const hit = doc.elementFromPoint ? doc.elementFromPoint(event.clientX, event.clientY) : event.target;
  if (!hit || !viewport.contains(hit) || hit.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="menu"], [role="listbox"]')) return;

  const column = hit.closest<HTMLElement>('[data-board-cards]');
  const original = event.target.closest<HTMLElement>('[data-board-cards]');
  if (!column && !original) return;
  // Leave nested scrollers (e.g. a card menu) in charge of their own wheel input.
  for (let node: Element | null = hit; node && node !== (column ?? viewport); node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return;
  }

  // At either edge, hand the next tick straight to the outer page.
  const target = column && canScroll(column, deltaY) ? column : viewport;
  if (target === viewport && !canScroll(viewport, deltaY)) {
    // At the page limit a stale target must not keep moving the old list.
    if (original && original !== column && canScroll(original, deltaY)) event.preventDefault();
    return;
  }
  const unit = deltaMode === WheelEvent.DOM_DELTA_PAGE ? target.clientHeight
    : deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(target).lineHeight) || 16 : 1;
  const before = target.scrollTop;
  target.scrollTop = before + deltaY * unit;
  if (target.scrollTop !== before) event.preventDefault();
}

export function useBoardWheel(dragging: boolean) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const board = root.current;
    if (!board || dragging) return;
    const viewport = board.closest<HTMLElement>('[data-board-viewport]') ?? board;
    viewport.addEventListener('wheel', scrollBoard, { passive: false });
    return () => viewport.removeEventListener('wheel', scrollBoard);
  }, [dragging]);
  return root;
}
