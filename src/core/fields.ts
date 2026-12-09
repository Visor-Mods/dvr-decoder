/** Field pictures as bytes (planar 4:2:0: luma, then the two chroma planes), and the three things done to them. */
import { LOWER, UPPER } from './marks.ts';
import type { Parity } from './plan.ts';
import { RecordingError } from './source.ts';

// ITU-R BT.601 studio-range black: Y = 16, neutral Cb/Cr = 128.
const LIMITED_RANGE_BLACK_Y = 16;
const NEUTRAL_CHROMA = 128;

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
    if (width % 2 || height % 2 || width <= 0 || height <= 0) {
      throw new RecordingError(`Unsupported video dimensions (${width}×${height}).`);
    }
    this.w = width;
    this.h = height;
    const chromaWidth = width / 2;
    const chromaHeight = height / 2;
    const ysize = width * height;
    const chromaSize = chromaWidth * chromaHeight;
    this.size = ysize + 2 * chromaSize;
    this.frameSize = 2 * this.size;
    this.planes = [
      [0, width, height],
      [ysize, chromaWidth, chromaHeight],
      [ysize + chromaSize, chromaWidth, chromaHeight],
    ];
    this.black = new Uint8Array(this.size);
    this.black.fill(LIMITED_RANGE_BLACK_Y, 0, ysize);
    this.black.fill(NEUTRAL_CHROMA, ysize);
  }

  /** Writes `picture` moved half a line, onto the lines of parity `to`, into `out`. */
  shift(picture: Uint8Array, to: Parity, out: Uint8Array): void {
    for (const [at, row, rows] of this.planes) {
      const end = at + row * rows;
      if (to === LOWER) {
        // Half a line down: average each row with the row below it; keep the last row.
        for (let i = at; i < end - row; i++) out[i] = (picture[i]! + picture[i + row]! + 1) >> 1;
        out.set(picture.subarray(end - row, end), end - row);
      } else {
        // Half a line up: keep the first row; average each remaining row with the row above it.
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
