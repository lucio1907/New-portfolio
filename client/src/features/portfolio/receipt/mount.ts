import type { PaperOptions, PaperScene } from "./paper.ts";

/** Null without WebGL 2. Asks not to get slow, emulated graphics, though not every browser honors it. */
const openContext = (canvas: HTMLCanvasElement) =>
  canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: true,
  });

const savesData = () => (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

/**
 * Brings the paper in once the reader gets close to it, so three.js never
 * competes with the first load. Whatever goes wrong, the HTML receipt is
 * already there and keeps working.
 */
export const mountPaper = (options: PaperOptions): PaperScene => {
  let scene: PaperScene | undefined;
  let cancelled = false;

  const load = async () => {
    const canvas = document.createElement("canvas");
    const context = openContext(canvas);
    if (!context) return;
    const [{ createPaper }] = await Promise.all([import("./paper.ts"), document.fonts.ready]);
    if (cancelled) return;
    canvas.className = "paper-canvas";
    canvas.setAttribute("aria-hidden", "true");
    options.stage.append(canvas);
    try {
      scene = createPaper(canvas, context, options);
    } catch (error) {
      canvas.remove();
      throw error;
    }
  };

  const nearby = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      nearby.disconnect();
      load().catch((error: unknown) => console.warn("The receipt stays flat:", error));
    },
    // The chapter starts a screen and a half down: any wider and this would run on load.
    { rootMargin: "25% 0px" },
  );
  if (!savesData()) nearby.observe(options.root);

  return {
    wake: () => scene?.wake(),
    destroy: () => {
      cancelled = true;
      nearby.disconnect();
      scene?.destroy();
    },
  };
};
