/**
 * The field mark the recorder writes with every picture: one SEI message of type user_data_unregistered whose
 * payload is the identifier below and 19 characters,
 *
 *   1        the layout's version
 *   0|1|x    the picture's lines: 0 = the lines 2r of a frame (upper field), 1 = the lines 2r+1 (lower field),
 *            x = not the lines of one field
 *   n|r|b|i  n = a field the decoder produced, r = the previous picture again, b = a black picture,
 *            i = a notice card picture (left out of the output)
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
export const NOTICE = 'i';
export type Kind = typeof FIELD | typeof REPEAT | typeof BLACK | typeof NOTICE;

export interface Mark {
  lines: Lines;
  kind: Kind;
  field: number;
  epoch: number;
}

// HEVC NAL and SEI constants (ITU-T H.265 Table 7-1 / Annex D).
const NAL_VCL_LIMIT = 32;            // NAL types 0..31 are coded slice segments (VCL)
const NAL_PREFIX_SEI = 39;           // PREFIX_SEI_NUT
const FIRST_SLICE_FLAG = 0x80;       // first_slice_segment_in_pic_flag (MSB of slice header)
const SEI_USER_DATA_UNREGISTERED = 5;

// Visor field-mark SEI layout: 2-byte NAL header + 2-byte SEI header + 16-byte UUID + 19-byte ASCII payload.
const MARK_HEADER_BYTES = 4;
const MARK_UUID_BYTES = 16;
const MARK_TEXT_BYTES = 19;
const MARK_PAYLOAD_BYTES = MARK_UUID_BYTES + MARK_TEXT_BYTES; // 35
const MARK_MIN_NAL_BYTES = MARK_HEADER_BYTES + MARK_PAYLOAD_BYTES; // 39
const MARK_TEXT_OFFSET = MARK_HEADER_BYTES + MARK_UUID_BYTES; // 20

const ASCII_ZERO = 0x30; // '0'
const ASCII_ONE = 0x31;  // '1'
const ASCII_NINE = 0x39; // '9'
const ASCII_A = 0x61;    // 'a'
const ASCII_B = 0x62;    // 'b'
const ASCII_F = 0x66;    // 'f'
const ASCII_I = 0x69;    // 'i'
const ASCII_R = 0x72;    // 'r'

const UUID = [0xa8, 0x96, 0xe9, 0x84, 0xe1, 0xf1, 0xd6, 0xe5, 0x9b, 0x9c, 0x78, 0xc1, 0xa7, 0x6d, 0x69, 0xaf];

function hexDigit(code: number): number {
  if (code >= ASCII_ZERO && code <= ASCII_NINE) return code - ASCII_ZERO;
  if (code >= ASCII_A && code <= ASCII_F) return code - ASCII_A + 10;
  return -1;
}

function hex8(nal: Uint8Array, at: number): number {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    const digit = hexDigit(nal[at + i]!);
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

function parseLines(code: number): Lines {
  if (code === ASCII_ZERO) return UPPER;
  if (code === ASCII_ONE) return LOWER;
  return NOLINES;
}

function parseKind(code: number): Kind {
  if (code === ASCII_R) return REPEAT;
  if (code === ASCII_B) return BLACK;
  if (code === ASCII_I) return NOTICE;
  return FIELD;
}

/** The mark in one NAL (without start code or length), or null. */
export function parseMark(nal: Uint8Array): Mark | null {
  if (nal.length < MARK_MIN_NAL_BYTES) return null;
  if (nalType(nal) !== NAL_PREFIX_SEI) return null;
  if (nal[2] !== SEI_USER_DATA_UNREGISTERED || nal[3] !== MARK_PAYLOAD_BYTES) return null;

  for (let i = 0; i < MARK_UUID_BYTES; i++) {
    if (nal[MARK_HEADER_BYTES + i] !== UUID[i]) return null;
  }
  if (nal[MARK_TEXT_OFFSET] !== ASCII_ONE) return null;

  const field = hex8(nal, MARK_TEXT_OFFSET + 3);
  const epoch = hex8(nal, MARK_TEXT_OFFSET + 11);
  if (field < 0 || epoch < 0) return null;

  return {
    lines: parseLines(nal[MARK_TEXT_OFFSET + 1]!),
    kind: parseKind(nal[MARK_TEXT_OFFSET + 2]!),
    field,
    epoch,
  };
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
      if (type === NAL_PREFIX_SEI) {
        const mark = parseMark(nal);
        if (mark) this.pending = mark;
        return;
      }
      const isFirstSlice = type < NAL_VCL_LIMIT && (nal[2]! & FIRST_SLICE_FLAG) !== 0;
      if (isFirstSlice) {
        this.marks.push(this.pending);
        this.pending = null;
      }
    });
  }
}
