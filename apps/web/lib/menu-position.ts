/**
 * Where a message's actions menu goes. The menu sits inside the scrolling message list, so a menu
 * that opens below the last message is cut off by the end of the list. It opens above the button
 * when there is no room below, and never grows taller than the part of the list that is in view.
 */

export type MenuEdges = { top: number; bottom: number; left: number; right: number };

export type MenuPlacement = {
  /** Opens above the button instead of below it. */
  above: boolean;
  /** Horizontal nudge in px, so the menu stays inside the window. */
  shiftX: number;
  /** Set when neither side has room for the whole menu; it then scrolls inside. */
  maxHeight?: number;
};

/** Space between the button and the menu. */
export const MENU_GAP = 4;
/** Space kept between the menu and the edge of what is in view. */
export const MENU_MARGIN = 8;

/**
 * `trigger` is the button's box, `menu` its size, `visible` the vertical span it can be seen in,
 * `align` the side of the button the menu is flush with, and `viewportWidth` the window's width.
 */
export function placeMenu({
  trigger,
  menu,
  visible,
  align,
  viewportWidth,
}: {
  trigger: MenuEdges;
  menu: { width: number; height: number };
  visible: { top: number; bottom: number };
  align: "left" | "right";
  viewportWidth: number;
}): MenuPlacement {
  const left = align === "right" ? trigger.right - menu.width : trigger.left;
  let shiftX = 0;
  if (left < MENU_MARGIN) shiftX = MENU_MARGIN - left;
  else if (left + menu.width > viewportWidth - MENU_MARGIN) shiftX = viewportWidth - MENU_MARGIN - (left + menu.width);

  // A button scrolled out of view can't be helped: the menu goes where it always did.
  if (trigger.bottom <= visible.top || trigger.top >= visible.bottom) return { above: false, shiftX };

  const roomBelow = visible.bottom - MENU_MARGIN - (trigger.bottom + MENU_GAP);
  const roomAbove = trigger.top - MENU_GAP - (visible.top + MENU_MARGIN);
  if (roomBelow >= menu.height) return { above: false, shiftX };
  if (roomAbove >= menu.height) return { above: true, shiftX };
  // Neither side fits: open toward the side with more room, as tall as that room allows.
  return roomAbove > roomBelow
    ? { above: true, shiftX, maxHeight: Math.max(roomAbove, 0) }
    : { above: false, shiftX, maxHeight: Math.max(roomBelow, 0) };
}

/**
 * The vertical span in which `element` can be seen: the scroll containers around it, cut by the
 * part of the window that is in view, which shrinks when an on-screen keyboard is open.
 */
export function visibleArea(element: HTMLElement): { top: number; bottom: number } {
  const viewport = window.visualViewport;
  let top = viewport?.offsetTop ?? 0;
  let bottom = top + (viewport?.height ?? window.innerHeight);
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (window.getComputedStyle(node).overflowY === "visible") continue;
    const box = node.getBoundingClientRect();
    top = Math.max(top, box.top + node.clientTop);
    bottom = Math.min(bottom, box.top + node.clientTop + node.clientHeight);
  }
  return { top, bottom };
}
