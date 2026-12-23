/** Which picture goes into which field period of the output, and how. */
import { BLACK, FIELD, LOWER, type Mark, NOLINES, NOTICE, REPEAT, UPPER } from './marks.ts';

export type Parity = typeof UPPER | typeof LOWER;

// Bit 31 is set by the goggles' decoder when a field counter value is unknown/unreliable.
const UNKNOWN_FIELD_BIT = 0x80000000;
const UINT32_MODULO = 4294967296; // 2^32 wraparound for 32-bit field counters

/**
 * as-is    the picture as recorded
 * shift    the picture's lines moved half a line, onto the other parity
 * black    a black picture
 * insert   a shifted copy put in as an extra period
 */
type Make = 'as-is' | 'shift' | 'black' | 'insert';

export interface Slot {
  /** Index of the picture in the recording. */
  picture: number;
  /** The lines this period holds in the output frame. */
  parity: Parity;
  make: Make;
}

interface Counts {
  'as-is': number;
  shift: number;
  black: number;
  insert: number;
  unmarked: number;
  held: number;
  notice: number;
}

export interface Plan {
  /** Parity of the first period: the field order of the output. */
  order: Parity;
  slots: Slot[];
  counts: Counts;
}

function isKnownParity(lines: number): lines is Parity {
  return lines === UPPER || lines === LOWER;
}

function isConsecutiveField(prev: Mark, cur: Mark): boolean {
  return cur.epoch === prev.epoch && cur.field === (prev.field + 1) % UINT32_MODULO;
}

function isFieldJump(prev: Mark | null, cur: Mark): boolean {
  if (prev === null) return false;
  if (((cur.field | prev.field) & UNKNOWN_FIELD_BIT) !== 0) return true;
  return !isConsecutiveField(prev, cur);
}

/**
 * Field periods each picture lasts, from the duration of each sample: the smallest step between two pictures
 * is one period. Returns the spans and that step.
 */
export function spansOf(deltas: ArrayLike<number>): { spans: number[]; tick: number } {
  const n = deltas.length;
  if (n < 2) return { spans: new Array<number>(n).fill(1), tick: 1 };

  let tick = Infinity;
  for (let i = 0; i < n - 1; i++) {
    if (deltas[i]! > 0 && deltas[i]! < tick) tick = deltas[i]!;
  }
  if (!Number.isFinite(tick)) return { spans: new Array<number>(n).fill(1), tick: 1 };

  const spans: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    spans.push(Math.max(1, pyRound(deltas[i]! / tick)));
  }
  spans.push(1);
  return { spans, tick };
}

/** Rounds halves to the even neighbour, matching Python's round() in the reference script. */
function pyRound(x: number): number {
  const floor = Math.floor(x);
  const rest = x - floor;
  if (rest < 0.5) return floor;
  if (rest > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Confirm the new parity with four more fields. A held picture can restore parity on its own. */
function paritySettled(marks: (Mark | null)[], spans: number[], i: number): boolean {
  const end = i + 4;
  if (end >= marks.length) return false;
  let expected = marks[i]!.lines;
  for (let j = i; j <= end; j++) {
    const mark = marks[j];
    if (spans[j] !== 1 || mark?.kind !== FIELD || mark.lines !== expected) return false;
    expected ^= 1;
  }
  return true;
}

/**
 * Plans which picture goes into each field period of the output.
 *
 * marks: per picture its mark or null; spans: how many field periods each picture lasts in the file;
 * firstGuess: for a file without any mark, the parity of its first picture.
 * A picture of the notice gets no slot, however long it lasts: it is not footage.
 */
export function planSlots(marks: (Mark | null)[], spans: number[], firstGuess: Parity | null = null): Plan {
  const slots: Slot[] = [];
  const counts: Counts = { 'as-is': 0, shift: 0, black: 0, insert: 0, unmarked: 0, held: 0, notice: 0 };
  let want: Parity | null = null;
  let last: Mark | null = null;
  let guess = firstGuess;

  const put = (picture: number, made: Make, parityOfPicture: number) => {
    let make = made;
    if (want === null) {
      want = isKnownParity(parityOfPicture) ? parityOfPicture : UPPER;
    }
    if (make === 'as-is' && isKnownParity(parityOfPicture) && parityOfPicture !== want) {
      make = 'shift';
    }
    slots.push({ picture, parity: want, make });
    counts[make]++;
    want = (want ^ 1) as Parity;
  };

  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    if (mark !== null && mark.kind === NOTICE) {
      counts.notice++;
      continue;
    }
    if (mark === null) {
      counts.unmarked++;
      let parity: number = NOLINES; // single lost mark: take the picture as it comes
      if (guess !== null) {
        // Unmarked recording: assume alternating fields starting from the guess.
        parity = guess;
        guess = (guess ^ 1) as Parity;
      }
      put(i, 'as-is', parity);
    } else if (mark.kind === BLACK) {
      put(i, 'black', NOLINES);
    } else if (mark.kind === REPEAT) {
      put(i, 'as-is', mark.lines); // shifted automatically when parity doesn't match
    } else {
      const parityCollision = want !== null && isKnownParity(mark.lines) && mark.lines !== want;
      // A lasting flip can blur every subsequent field even when the counter keeps counting.
      if (parityCollision && (isFieldJump(last, mark) || paritySettled(marks, spans, i))) {
        slots.push({ picture: i, parity: want!, make: 'insert' });
        counts.insert++;
        want = (want! ^ 1) as Parity;
      }
      put(i, 'as-is', mark.lines);
      last = mark;
    }

    const heldParity = mark !== null ? mark.lines : NOLINES;
    for (let k = 1; k < spans[i]!; k++) {
      counts.held++;
      put(i, 'as-is', heldParity);
    }
  }

  return { order: slots.length ? slots[0]!.parity : UPPER, slots, counts };
}

/** Two-line report on the file's field marks and planned output (kept in sync with python/dvr_deinterlace.py). */
export function describe(marks: (Mark | null)[], spans: number[], plan: Plan): string {
  const kinds = { [FIELD]: 0, [REPEAT]: 0, [BLACK]: 0, [NOTICE]: 0 };
  const lines = [0, 0, 0];
  let jumps = 0;
  let marked = 0;
  let last: Mark | null = null;

  for (const m of marks) {
    if (m === null) continue;
    marked++;
    kinds[m.kind]++;
    if (m.kind !== FIELD) continue;
    lines[m.lines]!++;
    if (last !== null && !isConsecutiveField(last, m)) jumps++;
    last = m;
  }

  let held = 0;
  for (let i = 0; i < spans.length; i++) {
    const m = marks[i];
    if (m === null || m === undefined || m.kind !== NOTICE) {
      held += spans[i]! - 1;
    }
  }
  const c = plan.counts;
  const firstField = plan.order === UPPER ? 'upper' : 'lower';
  return (
    `${marks.length} pictures, ${marked} marked: ${kinds[FIELD]} fields (${lines[UPPER]} upper, ${lines[LOWER]} lower, ` +
    `${lines[NOLINES]} without field lines), ${kinds[REPEAT]} repeats, ${kinds[BLACK]} black, ${kinds[NOTICE]} of the notice; ` +
    `${jumps} places where the field numbers do not count on; ${held} held field periods\n` +
    `output: ${firstField} field first, ${c['as-is']} periods as recorded, ` +
    `${c.shift} moved half a line, ${c.insert} inserted, ${c.black} black, ${c.notice} notice pictures left out`
  );
}
