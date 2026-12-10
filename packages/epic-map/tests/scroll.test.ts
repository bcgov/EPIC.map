// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { containWheel, scrollIntoNearestView } from "@/utils/scroll";

/** A list scrolled to 100, showing 200..400 of the viewport, with a row in it. */
const setUp = (rowTop: number, rowHeight = 20) => {
  const page = document.createElement("div");
  page.style.overflowY = "auto";
  const list = document.createElement("div");
  list.style.overflowY = "auto";
  list.scrollTop = 100;
  const wrapper = document.createElement("div");
  const row = document.createElement("button");
  wrapper.append(row);
  list.append(wrapper);
  page.append(list);
  document.body.append(page);
  page.scrollTop = 50;

  const box = (top: number, height: number) => () =>
    ({ top, bottom: top + height }) as DOMRect;
  list.getBoundingClientRect = box(200, 200);
  row.getBoundingClientRect = box(rowTop, rowHeight);
  return { page, list, row };
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("scrolling a row into its list's view", () => {
  it("scrolls up to a row above the view", () => {
    const { list, row } = setUp(150);

    scrollIntoNearestView(row);

    expect(list.scrollTop).toBe(50);
  });

  it("scrolls down just far enough for a row below the view", () => {
    const { list, row } = setUp(420);

    scrollIntoNearestView(row);

    expect(list.scrollTop).toBe(140);
  });

  it("shows the top of a row taller than the view", () => {
    const { list, row } = setUp(450, 500);

    scrollIntoNearestView(row);

    expect(list.scrollTop).toBe(350);
  });

  it("leaves a row in view, and the page, alone", () => {
    const { page, list, row } = setUp(250);

    scrollIntoNearestView(row);

    expect(list.scrollTop).toBe(100);
    expect(page.scrollTop).toBe(50);
  });

  it("does nothing for no row", () => {
    expect(() => scrollIntoNearestView(null)).not.toThrow();
  });
});

/** A widget root in `host`, with a button and a panel showing 100 of 300px scrolled to `top`. */
const widget = (top: number, host: HTMLElement = document.body) => {
  const root = document.createElement("div");
  const button = document.createElement("button");
  const panel = document.createElement("div");
  panel.style.overflowY = "auto";
  Object.defineProperty(panel, "scrollHeight", { value: 300 });
  Object.defineProperty(panel, "clientHeight", { value: 100 });
  const row = document.createElement("div");
  panel.append(row);
  root.append(button, panel);
  host.append(root);
  panel.scrollTop = top;
  return { button, row, release: containWheel(root) };
};

/** Whether the wheel was cancelled; one that is not, the browser may give the page. */
const cancelled = (target: Element, deltaY: number, ctrlKey = false) =>
  !target.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY,
      ctrlKey,
      bubbles: true,
      cancelable: true,
    }),
  );

describe("a wheel inside the widget (MAP-119)", () => {
  it("is cancelled over a control with nothing to scroll", () => {
    const { button } = widget(0);

    expect(cancelled(button, 100)).toBe(true);
  });

  it("scrolls a panel that has room, either way", () => {
    const { row } = widget(100);

    expect(cancelled(row, 100)).toBe(false);
    expect(cancelled(row, -100)).toBe(false);
  });

  it("is cancelled past the panel's end, so the page does not take it", () => {
    expect(cancelled(widget(200).row, 100)).toBe(true);
    expect(cancelled(widget(0).row, -100)).toBe(true);
  });

  it("is cancelled even when the host page around it can scroll", () => {
    const host = document.createElement("div");
    host.style.overflowY = "auto";
    Object.defineProperty(host, "scrollHeight", { value: 1000 });
    Object.defineProperty(host, "clientHeight", { value: 500 });
    document.body.append(host);
    const { button } = widget(0, host);

    expect(cancelled(button, 100)).toBe(true);
  });

  it("leaves ctrl+wheel to browser zoom", () => {
    const { button } = widget(0);

    expect(cancelled(button, 100, true)).toBe(false);
  });

  it("is left alone once released", () => {
    const { button, release } = widget(0);
    release();

    expect(cancelled(button, 100)).toBe(false);
  });
});
