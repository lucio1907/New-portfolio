import type { CanvasTexture } from "three";
import { Paper } from "./cloth.ts";
import { createHand } from "./hand.ts";
import { printReceipt } from "./texture.ts";
import { createSheet, createTexture, createView, type Sheet } from "./view.ts";

const STEP = 1 / 60;
const WALL_Z = -46;
/** Phones have less room to pull in, and less floor to litter. */
const PHONE = { floorLift: 36, tearPull: 48, maxFallen: 2 };
const DESKTOP = { floorLift: 84, tearPull: 80, maxFallen: 3 };
/** Pixels per second: keeping up with the scroll, and printing a fresh one on its own. */
const SCROLL_FEED = 2600;
const PRINT_FEED = 620;
const PRINT_DELAY = 0.45;
/** How much of the receipt the scroll must have printed before the keyboard is offered to tear it. */
const TEARABLE = 0.2;
/** What the canvas covers above the printer on phones, where the rest of the stage is out of its way. */
const PHONE_HEADROOM = 48;
/** Between sheets on the floor, so they never fight for the same depth. */
const PILE_GAP = 1.5;

export type PaperOptions = {
  root: HTMLElement;
  stage: HTMLElement;
  receipt: HTMLElement;
  slit: HTMLElement;
  tearButton: HTMLButtonElement;
  phone: boolean;
  /** How much of the HTML receipt the scroll has printed, from 0 to 1. */
  printed: () => number;
};

export type PaperScene = { wake: () => void; destroy: () => void };

/**
 * Puts a sheet of paper in the place of the HTML receipt, which stays in the
 * page as its content and as the measure of everything here. Rendering stops as
 * soon as nothing moves.
 */
export const createPaper = (canvas: HTMLCanvasElement, context: WebGL2RenderingContext, options: PaperOptions): PaperScene => {
  const { root, stage, receipt, slit, tearButton, phone, printed } = options;
  const { floorLift, tearPull, maxFallen } = phone ? PHONE : DESKTOP;
  const view = createView(canvas, context);
  let texture: CanvasTexture | undefined;
  let hanging: Sheet | undefined;
  let fallen: Sheet[] = [];
  let bounds = { width: 0, length: 0, left: 0, slotY: 0, floorY: 0 };
  let delay = 0;
  let reprinting = false;
  /** Asked for while the next sheet was still coming out. */
  let tearPending = false;
  let frame = 0;
  let last = 0;
  let debt = 0;

  const sheets = () => (hanging ? [hanging, ...fallen] : fallen);
  const wantedFeed = () => bounds.length * Math.max(0, Math.min(1, printed()));

  const hang = () => {
    if (!texture) return;
    const paper = new Paper({ ...bounds, wallZ: WALL_Z, tearPull });
    hanging = createSheet(paper, texture);
    view.scene.add(hanging.mesh);
  };

  const clearFloor = () => {
    hand.letGo();
    fallen.forEach((sheet) => sheet.dispose());
    fallen = [];
  };

  /** The torn sheet joins the pile, and the printer starts another one. */
  const replaceTorn = (torn: Sheet) => {
    fallen.push(torn);
    if (fallen.length > maxFallen) fallen.shift()?.dispose();
    fallen.forEach(({ paper }, index) => (paper.floorY = bounds.floorY + index * PILE_GAP));
    root.dataset.torn = String(Number(root.dataset.torn ?? 0) + 1);
    delay = PRINT_DELAY;
    reprinting = true;
    hang();
  };

  /** Returns how fast the paper came out, which is what shakes it. */
  const feed = (paper: Paper) => {
    if (delay > 0) {
      delay -= STEP;
      return 0;
    }
    const gap = wantedFeed() - paper.feed;
    const limit = (reprinting ? PRINT_FEED : SCROLL_FEED) * STEP;
    const eased = reprinting || Math.abs(gap) < 0.3 ? gap : gap * 0.3;
    const move = Math.max(-limit, Math.min(limit, eased));
    paper.setFeed(paper.feed + move);
    if (Math.abs(gap) < 1) reprinting = false;
    return Math.abs(move) / STEP;
  };

  const step = () => {
    if (!hanging) return;
    const speed = feed(hanging.paper);
    hanging.paper.step(STEP, Math.min(900, speed));
    fallen.forEach(({ paper }) => paper.step(STEP));
    if (tearPending && hanging.paper.feed >= bounds.length * TEARABLE) {
      tearPending = false;
      hanging.paper.tear();
    }
    if (hanging.paper.torn) replaceTorn(hanging);
  };

  const moving = () =>
    Boolean(hanging) &&
    (delay > 0 || tearPending || Math.abs(wantedFeed() - (hanging?.paper.feed ?? 0)) > 0.01 || sheets().some(({ paper }) => !paper.asleep));

  const tick = (now: number) => {
    debt = Math.min(debt + (now - last) / 1000, STEP * 3);
    last = now;
    for (; debt >= STEP; debt -= STEP) step();
    sheets().forEach((sheet) => sheet.sync());
    view.render();
    frame = moving() ? requestAnimationFrame(tick) : 0;
    // By the scroll and not by the sheet, so the button keeps its focus while the next one prints.
    tearButton.hidden = wantedFeed() < bounds.length * TEARABLE;
    if (tearButton.hidden) tearPending = false;
    root.dataset.printed = String(hanging !== undefined && hanging.paper.feed > bounds.length - 1);
  };

  const wake = () => {
    if (frame || !hanging) return;
    last = performance.now();
    debt = STEP;
    frame = requestAnimationFrame(tick);
  };

  const hand = createHand({ stage, canvas, view, sheets, onMove: wake });

  const clear = () => {
    clearFloor();
    hanging?.dispose();
    hanging = undefined;
    // Last: letting go of a held sheet asks for one more frame.
    cancelAnimationFrame(frame);
    frame = 0;
    texture?.dispose();
    texture = undefined;
    delay = 0;
    reprinting = false;
    tearPending = false;
  };

  const show = (visible: boolean) => {
    if (visible) root.dataset.paper = "on";
    else delete root.dataset.paper;
    if (!visible) tearButton.hidden = true;
  };

  const layout = () => {
    clear();
    const box = stage.getBoundingClientRect();
    const slot = slit.offsetHeight > 0 ? slit : (receipt.parentElement ?? receipt);
    const slotTop = slot.getBoundingClientRect().top - box.top + slit.offsetHeight / 2;
    const top = phone ? Math.max(0, Math.round(slotTop - PHONE_HEADROOM)) : 0;
    const width = stage.clientWidth;
    const height = stage.clientHeight - top;
    canvas.style.top = `${top}px`;
    canvas.style.height = `${height}px`;
    const print = printReceipt(receipt, Math.ceil(Math.min(window.devicePixelRatio, 2) * 1.5));
    bounds = {
      width: print.width,
      length: print.length,
      left: receipt.getBoundingClientRect().left - box.left - width / 2,
      slotY: height / 2 - (slotTop - top),
      floorY: -height / 2 + floorLift,
    };
    // Too short a stage would crumple the sheet on the floor: the HTML receipt reads better.
    const fits = bounds.slotY - bounds.length > bounds.floorY;
    show(fits);
    if (!fits) return;
    texture = createTexture(print.canvas, view);
    view.resize(width, height, WALL_Z, bounds.floorY);
    hang();
    // Where the HTML receipt already is, so swapping one for the other goes unnoticed.
    hanging?.paper.setFeed(wantedFeed());
    wake();
  };

  /** It runs on its own time, so nobody else would catch this and the receipt would stay invisible. */
  const layoutOrGiveUp = () => {
    try {
      layout();
    } catch (error) {
      console.warn("The receipt goes back to flat:", error);
      destroy();
    }
  };

  let resizing: ReturnType<typeof setTimeout> | undefined;
  const sizes = new ResizeObserver(() => {
    clearTimeout(resizing);
    resizing = setTimeout(layoutOrGiveUp, hanging ? 150 : 0);
  });
  sizes.observe(stage);
  sizes.observe(receipt);

  // Out of sight, someone sweeps the floor.
  const sight = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting || fallen.length === 0) return;
    clearFloor();
    wake();
  });
  sight.observe(stage);

  const tear = () => {
    tearPending = true;
    wake();
  };
  tearButton.addEventListener("click", tear);

  const destroy = () => {
    clearTimeout(resizing);
    sizes.disconnect();
    sight.disconnect();
    tearButton.removeEventListener("click", tear);
    canvas.removeEventListener("webglcontextlost", destroy);
    clear();
    hand.destroy();
    show(false);
    delete root.dataset.printed;
    delete root.dataset.torn;
    view.dispose();
    canvas.remove();
  };
  // The graphics driver can take the canvas away at any time: the HTML receipt comes back.
  canvas.addEventListener("webglcontextlost", destroy);

  return { wake, destroy };
};
