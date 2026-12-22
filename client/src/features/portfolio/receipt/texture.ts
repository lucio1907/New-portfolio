/** The zigzag hangs below the HTML receipt's box, and is part of the sheet here. */
export const TEETH = 8;

type Print = { canvas: HTMLCanvasElement; width: number; length: number };

/** Every word of the receipt, where the browser put it: wrapping, centering and language come for free. */
const eachWord = (receipt: HTMLElement, visit: (word: string, box: DOMRect, style: CSSStyleDeclaration) => void) => {
  const walker = document.createTreeWalker(receipt, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const style = getComputedStyle(node.parentElement as HTMLElement);
    for (const match of (node.textContent ?? "").matchAll(/\S+/g)) {
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      visit(match[0], range.getBoundingClientRect(), style);
    }
  }
};

/** Prints the HTML receipt onto a canvas, word by word, so both look the same. */
export const printReceipt = (receipt: HTMLElement, scale: number): Print => {
  const width = receipt.offsetWidth;
  const length = receipt.offsetHeight + TEETH;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(length * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no 2D canvas to print the receipt on");

  const origin = receipt.getBoundingClientRect();
  const { backgroundColor, color } = getComputedStyle(receipt);
  context.scale(scale, scale);
  context.fillStyle = backgroundColor;
  context.fillRect(0, 0, width, length);
  context.fillStyle = color;
  context.strokeStyle = color;

  eachWord(receipt, (word, box, style) => {
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    context.fillText(word, box.left - origin.left, box.top - origin.top + context.measureText(word).fontBoundingBoxAscent);
  });

  context.setLineDash([3, 3]);
  for (const rule of receipt.querySelectorAll("hr")) {
    const box = rule.getBoundingClientRect();
    const y = box.top - origin.top + 0.5;
    context.beginPath();
    context.moveTo(box.left - origin.left, y);
    context.lineTo(box.right - origin.left, y);
    context.stroke();
  }
  return { canvas, width, length };
};
