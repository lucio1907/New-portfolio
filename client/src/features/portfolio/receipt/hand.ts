import { Plane, Raycaster, Vector2, Vector3 } from "three";
import type { Paper } from "./cloth.ts";
import type { Sheet, View } from "./view.ts";

/** How far the paper is lifted off the wall, so it bends instead of sliding. */
const LIFT = 46;

type HandOptions = { stage: HTMLElement; canvas: HTMLCanvasElement; view: View; sheets: () => Sheet[]; onMove: () => void };

/**
 * Lets the reader grab any sheet. On touch screens the stage only allows
 * vertical panning (CSS touch-action): swiping up or down over the paper scrolls
 * the page and cancels the grab, and a drag that starts sideways is ours.
 */
export const createHand = ({ stage, canvas, view, sheets, onMove }: HandOptions) => {
  const listeners = new AbortController();
  const ray = new Raycaster();
  const plane = new Plane(new Vector3(0, 0, 1), 0);
  let held: Paper | null = null;

  const aim = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    const x = ((event.clientX - box.left) / box.width) * 2 - 1;
    const y = 1 - ((event.clientY - box.top) / box.height) * 2;
    ray.setFromCamera(new Vector2(x, y), view.camera);
  };

  const pick = (event: PointerEvent) => {
    aim(event);
    const visible = sheets().filter(({ mesh }) => mesh.visible);
    const [hit] = ray.intersectObjects(visible.map(({ mesh }) => mesh));
    const sheet = visible.find(({ mesh }) => mesh === hit?.object);
    return hit?.face && sheet ? { point: hit.point, face: hit.face, paper: sheet.paper } : null;
  };

  const pull = (event: PointerEvent) => {
    aim(event);
    const point = ray.ray.intersectPlane(plane, new Vector3());
    if (point) held?.moveGrab(point.x, point.y, point.z);
    onMove();
  };

  const letGo = () => {
    if (!held) return;
    held.release();
    held = null;
    delete stage.dataset.hand;
    onMove();
  };

  const down = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const hit = pick(event);
    if (!hit) return;
    const { point, face, paper } = hit;
    const distance = (index: number) => point.distanceTo(new Vector3().fromArray(paper.pos, index * 3));
    const [nearest] = [face.a, face.b, face.c].sort((a, b) => distance(a) - distance(b));
    held = paper;
    paper.grabAt(nearest);
    plane.constant = -(point.z + LIFT);
    stage.setPointerCapture(event.pointerId);
    stage.dataset.hand = "closed";
    pull(event);
  };

  const move = (event: PointerEvent) => {
    if (held) {
      pull(event);
      return;
    }
    if (event.pointerType !== "mouse") return;
    if (pick(event)) stage.dataset.hand = "open";
    else delete stage.dataset.hand;
  };

  // Paper can lie over the screenshot, and the browser would start dragging the picture instead.
  const keepHold = (event: DragEvent) => {
    if (held) event.preventDefault();
  };

  const options = { signal: listeners.signal };
  stage.addEventListener("dragstart", keepHold, options);
  stage.addEventListener("pointerdown", down, options);
  stage.addEventListener("pointermove", move, options);
  stage.addEventListener("pointerup", letGo, options);
  stage.addEventListener("pointercancel", letGo, options);

  return {
    letGo,
    destroy: () => {
      listeners.abort();
      letGo();
    },
  };
};
