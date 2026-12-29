import { afterEach, describe, expect, it, vi } from "vitest";
import { MENU_GAP, MENU_MARGIN, placeMenu, visibleArea } from "./menu-position";

/** A 28 px button at `top`, 20 px from the right edge of an 800 px window unless `left` is given. */
const button = (top: number, left = 752) => ({ top, bottom: top + 28, left, right: left + 28 });

const place = ({
  top = 300,
  left,
  height = 154,
  visible = { top: 100, bottom: 700 },
  align = "right" as const,
  viewportWidth = 800,
}: {
  top?: number;
  left?: number;
  height?: number;
  visible?: { top: number; bottom: number };
  align?: "left" | "right";
  viewportWidth?: number;
} = {}) => placeMenu({ trigger: button(top, left), menu: { width: 208, height }, visible, align, viewportWidth });

/** Enough of an element for visibleArea: a box, a border on its top and bottom edges, and whether it clips. */
type Fake = {
  parentElement: Fake | null;
  clips: boolean;
  clientTop: number;
  clientHeight: number;
  getBoundingClientRect: () => { top: number; bottom: number };
};
const fake = (box: { top: number; bottom: number }, clips = false, parent: Fake | null = null, border = 0): Fake => ({
  parentElement: parent,
  clips,
  clientTop: border,
  clientHeight: box.bottom - box.top - 2 * border,
  getBoundingClientRect: () => box,
});
const asElement = (node: Fake) => node as unknown as HTMLElement;

/** A window showing `height` px from `offsetTop`, as with an on-screen keyboard open. */
function windowShowing(height: number, offsetTop = 0) {
  vi.stubGlobal("window", {
    innerHeight: 800,
    visualViewport: { offsetTop, height },
    getComputedStyle: (node: Fake) => ({ overflowY: node.clips ? "auto" : "visible" }),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("visibleArea", () => {
  it("is the part of the scroll container that is in view", () => {
    windowShowing(800);
    const list = fake({ top: 100, bottom: 400 }, true);
    expect(visibleArea(asElement(fake({ top: 300, bottom: 380 }, false, list)))).toEqual({ top: 100, bottom: 400 });
  });

  it("stops at the end of the window when the list is taller", () => {
    windowShowing(800);
    const list = fake({ top: 100, bottom: 900 }, true);
    expect(visibleArea(asElement(fake({ top: 700, bottom: 780 }, false, list)))).toEqual({ top: 100, bottom: 800 });
  });

  it("stops where the on-screen keyboard begins", () => {
    windowShowing(450, 20);
    const list = fake({ top: 100, bottom: 900 }, true);
    expect(visibleArea(asElement(fake({ top: 300, bottom: 380 }, false, list)))).toEqual({ top: 100, bottom: 470 });
  });

  it("uses the inner edge of a scroll container with a border", () => {
    windowShowing(800);
    const list = fake({ top: 100, bottom: 400 }, true, null, 2);
    expect(visibleArea(asElement(fake({ top: 300, bottom: 380 }, false, list)))).toEqual({ top: 102, bottom: 398 });
  });
});

describe("placeMenu", () => {
  it("opens below the button when the list shows enough room", () => {
    expect(place({ top: 300 })).toEqual({ above: false, shiftX: 0 });
  });

  it("opens below the button right up to the edge of what is in view", () => {
    const top = 700 - MENU_MARGIN - 154 - MENU_GAP - 28;
    expect(place({ top })).toEqual({ above: false, shiftX: 0 });
    expect(place({ top: top + 1 })).toEqual({ above: true, shiftX: 0 });
  });

  it("opens above the last message, whose menu would be cut off by the end of the list", () => {
    expect(place({ top: 620 })).toEqual({ above: true, shiftX: 0 });
    expect(place({ top: 620, height: 80 })).toEqual({ above: true, shiftX: 0 });
  });

  it("treats the keyboard as the end of what is in view", () => {
    // The list is as tall as before, but only the part down to 450 is in view.
    expect(place({ top: 300 })).toEqual({ above: false, shiftX: 0 });
    expect(place({ top: 300, visible: { top: 100, bottom: 450 } })).toEqual({ above: true, shiftX: 0 });
  });

  it("opens toward the side with more room, as tall as that room allows, when neither side fits", () => {
    // 150 px below the button, none above it.
    expect(place({ top: 110, visible: { top: 100, bottom: 300 } })).toEqual({ above: false, shiftX: 0, maxHeight: 150 });
    // 20 px below, 128 px above.
    expect(place({ top: 240, visible: { top: 100, bottom: 300 } })).toEqual({ above: true, shiftX: 0, maxHeight: 128 });
    // 60 px below, 288 px above: the whole menu fits above.
    expect(place({ top: 400, visible: { top: 100, bottom: 500 } })).toEqual({ above: true, shiftX: 0 });
  });

  it("gives a menu no height when the button is taller than what is in view", () => {
    expect(place({ top: 96, visible: { top: 100, bottom: 120 } })).toEqual({ above: false, shiftX: 0, maxHeight: 0 });
  });

  it("keeps the menu as it was when the button itself is out of view", () => {
    expect(place({ top: 900 })).toEqual({ above: false, shiftX: 0 });
    expect(place({ top: 20 })).toEqual({ above: false, shiftX: 0 });
  });

  it("nudges a menu that would cross the left edge of the window", () => {
    expect(place({ top: 300, left: 2, align: "left" })).toEqual({ above: false, shiftX: 6 });
  });

  it("nudges a menu that would cross the right edge of the window", () => {
    expect(place({ top: 300, left: 700, align: "left" })).toEqual({ above: false, shiftX: -116 });
  });

  it("leaves a menu that is inside the window where it is", () => {
    expect(place({ top: 300 })).toEqual({ above: false, shiftX: 0 });
    expect(place({ top: 300, left: 100, align: "left" })).toEqual({ above: false, shiftX: 0 });
  });
});
