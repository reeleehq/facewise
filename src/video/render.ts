/**
 * The default `render` of pass 2 (`redact`): draw the frame, then paint an opaque shape over
 * every box the covering policy asked for. Opaque on purpose: a blur or a mosaic can be
 * undone, a fill cannot. One canvas is reused for the whole video (`redact` awaits the sink
 * before the next frame), which is also what an encoder bound to one canvas needs.
 */
import type { Box } from '../schema';
import type { CoverRenderer, CoveredFrame } from './cover';

/** The part of a canvas this needs (an `OffscreenCanvas` has it). */
export interface CoverCanvas {
  width: number;
  height: number;
  getContext(kind: '2d'): CoverContext | null;
}

export interface CoverContext {
  fillStyle: unknown;
  drawImage(image: never, x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
}

export interface CoverRendererOptions<C extends CoverCanvas> {
  /** The size written, in pixels. */
  width: number;
  height: number;
  /** Default: black. */
  fill?: string;
  /** Default: an `OffscreenCanvas` (browsers and workers). */
  createCanvas?: (width: number, height: number) => C;
  /** Paint one cover, in pixels; default: a filled rectangle. */
  paint?: (ctx: CoverContext, x: number, y: number, w: number, h: number, frame: CoveredFrame) => void;
}

/** A normalised box in whole pixels, rounded OUTWARD (never smaller than asked) and kept inside. */
export function toPixels(box: Box, width: number, height: number): [x: number, y: number, w: number, h: number] {
  const eps = 1e-6;
  const x0 = Math.max(0, Math.floor(box.x * width + eps));
  const y0 = Math.max(0, Math.floor(box.y * height + eps));
  const x1 = Math.min(width, Math.ceil((box.x + box.w) * width - eps));
  const y1 = Math.min(height, Math.ceil((box.y + box.h) * height - eps));
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}

export function coverRenderer<C extends CoverCanvas = OffscreenCanvas>({
  width,
  height,
  fill = '#000',
  createCanvas = (w, h) => new OffscreenCanvas(w, h) as unknown as C,
  paint,
}: CoverRendererOptions<C>): CoverRenderer<C> {
  let canvas: C | undefined;
  return (frame) => {
    canvas ??= createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('facewise: no 2d context to draw the covers on');
    // raises for an ImageData frame, which is better than writing an uncovered or blank one
    ctx.drawImage(frame.image as never, 0, 0, width, height);
    ctx.fillStyle = fill;
    for (const box of frame.boxes) {
      const [x, y, w, h] = toPixels(box, width, height);
      if (paint) paint(ctx, x, y, w, h, frame);
      else ctx.fillRect(x, y, w, h);
    }
    return canvas;
  };
}
