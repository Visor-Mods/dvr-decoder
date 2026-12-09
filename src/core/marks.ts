/**
 * The field mark the recorder writes with every picture: one SEI message of type user_data_unregistered whose
 * payload is the identifier below and 19 characters,
 *
 *   1        the layout's version
 *   0|1|x    the picture's lines: 0 = the lines 2r of a frame (upper field), 1 = the lines 2r+1 (lower field),
 *            x = not the lines of one field
 *   n|r|b    n = a field the decoder produced, r = the previous picture again, b = a black picture
 *   8 hex    the decoder's number of the field
 *   8 hex    the decoder's epoch: numbers count on by one per field inside an epoch
 */
import { eachNal, nalType } from './hevc.ts';

export const UPPER = 0;
export const LOWER = 1;
export const NOLINES = 2;
export type Lines = typeof UPPER | typeof LOWER | typeof NOLINES;

export const FIELD = 'n';
export const REPEAT = 'r';
export const BLACK = 'b';
export type Kind = typeof FIELD | typeof REPEAT | typeof BLACK;

export interface Mark {
  lines: Lines;
  kind: Kind;
  field: number;
  epoch: number;
}

const UUID = [0xa8, 0x96, 0xe9, 0x84, 0xe1, 0xf1, 0xd6, 0xe5, 0x9b, 0x9c, 0x78, 0xc1, 0xa7, 0x6d, 0x69, 0xaf];

function hex8(nal: Uint8Array, at: number): number {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const c = nal[at + i]!;
    const d = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (d < 0) return -1;
    v = v * 16 + d;
  }
  return v;
}

/** The mark in one NAL (without start code or length), or null. */
export function parseMark(nal: Uint8Array): Mark | null {
  if (nal.length < 39 || nalType(nal) !== 39 || nal[2] !== 5 || nal[3] !== 35) return null;
  for (let i = 0; i < 16; i++) if (nal[4 + i] !== UUID[i]) return null;
  if (nal[20] !== 0x31) return null;
  const field = hex8(nal, 23);
  const epoch = hex8(nal, 31);
  if (field < 0 || epoch < 0) return null;
  const lines: Lines = nal[21] === 0x30 ? UPPER : nal[21] === 0x31 ? LOWER : NOLINES;
  const kind: Kind = nal[22] === 0x72 ? REPEAT : nal[22] === 0x62 ? BLACK : FIELD;
  return { lines, kind, field, epoch };
}

/**
 * Collects the marks of a stream, picture by picture. Feed it the samples in file order; `marks` then holds
 * one entry per picture: its mark or null. A mark belongs to the next picture that starts after it.
 */
export class MarkReader {
  readonly marks: (Mark | null)[] = [];
  private pending: Mark | null = null;
  private readonly lengthSize: number;

  constructor(lengthSize: number) {
    this.lengthSize = lengthSize;
  }

  /** False when the sample's NAL lengths do not fit it. */
  sample(sample: Uint8Array): boolean {
    return eachNal(sample, this.lengthSize, (nal) => {
      if (nal.length < 3) return;
      const type = nalType(nal);
      if (type === 39) {
        const mark = parseMark(nal);
        if (mark) this.pending = mark;
      } else if (type < 32 && nal[2]! & 0x80) {        // first slice of a picture
        this.marks.push(this.pending);
        this.pending = null;
      }
    });
  }
}
