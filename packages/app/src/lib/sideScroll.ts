/**
 * Sideways rows on a mouse.
 *
 * `.rail` (home sections, related titles) and `.chips--scroll` (category and
 * order filters, chart issues, tags, favourite folders) hide their scrollbar
 * and were left to touch: on the desktop a plain wheel only ever scrolls the
 * page body, and pressing and dragging across a card selects text instead of
 * moving the row. The content past the fold was simply unreachable.
 *
 * Mouse input is bridged here once, globally, instead of on each component:
 *   - a vertical wheel over an overflowing row scrolls it sideways, and at
 *     either end hands the gesture back to the page so the row is not a trap;
 *   - a mouse press followed by a horizontal drag scrolls the row, and the
 *     click that ends the drag is swallowed so a card is not opened by it.
 *
 * Only `pointerType === 'mouse'` drags are claimed: touch already pans these
 * rows natively, and trackpad horizontal gestures already arrive as `deltaX`.
 */

const ROW_SELECTOR = '.rail, .chips--scroll';

/** How far a press has to travel before it is a drag rather than a click. */
const DRAG_PX = 6;

/** One wheel notch in line mode, when `deltaMode` gives lines instead of px. */
const LINE_PX = 16;

function overflowingRow(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest<HTMLElement>(ROW_SELECTOR);
  if (!row) return null;
  /* A row that fits is not a sideways row; a wheel there must scroll the page. */
  return row.scrollWidth > row.clientWidth + 1 ? row : null;
}

let installed = false;

export function installSideScroll(): void {
  if (installed) return;
  installed = true;

  const onWheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey) return;
    const row = overflowingRow(event.target);
    if (!row) return;
    /* Trackpads and horizontal wheels send deltaX; the browser already handles
       those. Only a vertical wheel — the only thing a mouse has — needs
       translating. */
    if (event.deltaX !== 0 && Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const step =
      event.deltaMode === 1
        ? event.deltaY * LINE_PX
        : event.deltaMode === 2
          ? event.deltaY * row.clientWidth
          : event.deltaY;
    if (!step) return;
    const max = row.scrollWidth - row.clientWidth;
    const next = Math.min(max, Math.max(0, row.scrollLeft + step));
    /* At the edge there is nowhere to go: let the page scroll instead of
       swallowing the gesture. */
    if (next === row.scrollLeft) return;
    event.preventDefault();
    row.scrollLeft = next;
  };

  interface Drag {
    row: HTMLElement;
    pointerId: number;
    startX: number;
    startLeft: number;
    moved: boolean;
  }

  let drag: Drag | null = null;
  /* A drag that ends over a card still produces a click; it has to be eaten
     before React sees it. The timer is only a fallback for the case where no
     click follows (pointer released outside the window). */
  let swallowClick = false;
  let swallowTimer = 0;

  const endDrag = (event?: PointerEvent) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const state = drag;
    drag = null;
    if (!state.moved) return;
    state.row.classList.remove('is-dragging');
    try {
      if (state.row.hasPointerCapture(state.pointerId)) state.row.releasePointerCapture(state.pointerId);
    } catch {
      /* the capture is already gone */
    }
    swallowClick = true;
    window.clearTimeout(swallowTimer);
    swallowTimer = window.setTimeout(() => {
      swallowClick = false;
    }, 0);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const row = overflowingRow(event.target);
    if (!row) return;
    drag = {
      row,
      pointerId: event.pointerId,
      startX: event.clientX,
      startLeft: row.scrollLeft,
      moved: false,
    };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(dx) < DRAG_PX) return;
      drag.moved = true;
      drag.row.classList.add('is-dragging');
      /* A press that has started selecting text must not leave a selection
         smeared across the cards behind the drag. */
      window.getSelection()?.removeAllRanges();
      /* Capture from here on, so a fast drag that leaves the window still
         ends cleanly; done only once the press is a drag, because capture
         would retarget the click of a plain press away from the card. */
      try {
        drag.row.setPointerCapture(drag.pointerId);
      } catch {
        /* older engines without capture still work inside the window */
      }
    }
    event.preventDefault();
    drag.row.scrollLeft = drag.startLeft - dx;
  };

  const onClickCapture = (event: MouseEvent) => {
    if (!swallowClick) return;
    swallowClick = false;
    window.clearTimeout(swallowTimer);
    event.preventDefault();
    event.stopPropagation();
  };

  window.addEventListener('wheel', onWheel, { passive: false, capture: true });
  window.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true });
  window.addEventListener('pointermove', onPointerMove, { passive: false, capture: true });
  window.addEventListener('pointerup', endDrag, { passive: true, capture: true });
  window.addEventListener('pointercancel', endDrag, { passive: true, capture: true });
  window.addEventListener('blur', () => endDrag());
  window.addEventListener('click', onClickCapture, { capture: true });
}
