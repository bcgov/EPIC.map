const scrollable = (overflow: string) =>
  overflow === "auto" || overflow === "scroll";

const scrolls = (element: Element) =>
  scrollable(getComputedStyle(element).overflowY);

/** Room to move `delta` from `at`, in a view of `view` over `size`. */
const hasRoom = (delta: number, at: number, view: number, size: number) =>
  delta < 0 ? at > 0 : delta > 0 && at + view < size - 1;

/** Whether the element can still scroll the way a wheel turns. */
const canScroll = (element: Element, deltaX: number, deltaY: number) => {
  const { overflowX, overflowY } = getComputedStyle(element);
  const { scrollTop, clientHeight, scrollHeight } = element;
  const { scrollLeft, clientWidth, scrollWidth } = element;
  return (
    (scrollable(overflowY) &&
      hasRoom(deltaY, scrollTop, clientHeight, scrollHeight)) ||
    (scrollable(overflowX) &&
      hasRoom(deltaX, scrollLeft, clientWidth, scrollWidth))
  );
};

/**
 * Cancels a wheel inside `root` that nothing there can scroll, so the host page
 * never scrolls under the map (MAP-119). Ctrl+wheel is left to browser zoom.
 */
export const containWheel = (root: HTMLElement): (() => void) => {
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented) return;
    let element = event.target instanceof Element ? event.target : null;
    while (element && root.contains(element)) {
      if (canScroll(element, event.deltaX, event.deltaY)) return;
      element = element.parentElement;
    }
    event.preventDefault();
  };
  root.addEventListener("wheel", onWheel, { passive: false });
  return () => root.removeEventListener("wheel", onWheel);
};

/**
 * Scrolls the element's nearest scrolling ancestor just far enough to show it.
 * Not scrollIntoView: that scrolls every ancestor, and the widget must not move
 * the host page it is embedded in.
 */
export const scrollIntoNearestView = (element: HTMLElement | null) => {
  let container = element?.parentElement ?? null;
  while (container && !scrolls(container)) container = container.parentElement;
  if (!element || !container) return;

  const { top, bottom } = element.getBoundingClientRect();
  const view = container.getBoundingClientRect();
  if (top < view.top) {
    container.scrollTop -= view.top - top;
  } else if (bottom > view.bottom) {
    // A row taller than the view shows its top.
    container.scrollTop += Math.min(bottom - view.bottom, top - view.top);
  }
};
