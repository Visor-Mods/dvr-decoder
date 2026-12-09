/** Field pictures as bytes (planar 4:2:0: luma, then the two chroma planes), and the three things done to them. */
import { LOWER, UPPER } from './marks.ts';
import type { Parity } from './plan.ts';
import { RecordingError } from './source.ts';

export class Fields {
  readonly w: number;
  readonly h: number;
  /** Bytes of one field picture. */
  readonly size: number;
  /** Bytes of one frame: two fields. */
  readonly frameSize: number;
  readonly black: Uint8Array;
  /** The planes of a field picture: [offset, row length, rows]. */
  private readonly planes: [number, number, number][];

  constructor(width: number, height: number) {
    if (width % 2 || height % 2 || width <= 0 || height <= 0) throw new RecordingError(`Unsupported video dimensions (${width}×${height}).`);
    this.w = width;
    this.h = height;
    const cw = width / 2;
    const ch = height / 2;
    const ysize = width * height;
    this.size = ysize + 2 * cw * ch;
    this.frameSize = 2 * this.size;
    this.planes = [[0, width, height], [ysize, cw, ch], [ysize + cw * ch, cw, ch]];
    this.black = new Uint8Array(this.size).fill(16, 0, ysize).fill(128, ysize);
  }

  /** Writes `picture` moved half a line, onto the lines of parity `to`, into `out`. */
  shift(picture: Uint8Array, to: Parity, out: Uint8Array): void {
    for (const [at, row, rows] of this.planes) {
      const end = at + row * rows;
      if (to === LOWER) {
        // Half a line down: the mean of each line and the one below it; the last line stays.
        for (let i = at; i < end - row; i++) out[i] = (picture[i]! + picture[i + row]! + 1) >> 1;
        out.set(picture.subarray(end - row, end), end - row);
      } else {
        // Half a line up: the first line stays; each other is the mean of the line above it and itself.
        out.set(picture.subarray(at, at + row), at);
        for (let i = at + row; i < end; i++) out[i] = (picture[i - row]! + picture[i]! + 1) >> 1;
      }
    }
  }

  /** Writes a frame of twice the height into `out`: `upper` on the even lines, `lower` on the odd ones. */
  weave(upper: Uint8Array, lower: Uint8Array, out: Uint8Array): void {
    for (const [at, row, rows] of this.planes) {
      let to = 2 * at;
      for (let from = at; from < at + row * rows; from += row) {
        out.set(upper.subarray(from, from + row), to);
        out.set(lower.subarray(from, from + row), to + row);
        to += 2 * row;
      }
    }
  }
}

export { LOWER, UPPER };
