/** Which picture goes into which field period of the output, and how. */
import { BLACK, FIELD, LOWER, type Mark, NOLINES, REPEAT, UPPER } from './marks.ts';

export type Parity = typeof UPPER | typeof LOWER;

/**
 * as-is    the picture as recorded
 * shift    the picture's lines moved half a line, onto the other parity
 * black    a black picture
 * insert   a shifted copy put in as an extra period
 */
export type Make = 'as-is' | 'shift' | 'black' | 'insert';

export interface Slot {
  /** Index of the picture in the recording. */
  picture: number;
  /** The lines this period holds in the output frame. */
  parity: Parity;
  make: Make;
}

export interface Counts {
  'as-is': number;
  shift: number;
  black: number;
  insert: number;
  unmarked: number;
  held: number;
}

export interface Plan {
  /** Parity of the first period: the field order of the output. */
  order: Parity;
  slots: Slot[];
  counts: Counts;
}

/**
 * Field periods each picture lasts, from the duration of each sample: the smallest step between two pictures
 * is one period. Returns the spans and that step.
 */
export function spansOf(deltas: ArrayLike<number>): { spans: number[]; tick: number } {
  const n = deltas.length;
  if (n < 2) return { spans: new Array<number>(n).fill(1), tick: 1 };
  let tick = Infinity;
  for (let i = 0; i < n - 1; i++) if (deltas[i]! > 0 && deltas[i]! < tick) tick = deltas[i]!;
  if (!Number.isFinite(tick)) return { spans: new Array<number>(n).fill(1), tick: 1 };
  const spans: number[] = [];
  for (let i = 0; i < n - 1; i++) spans.push(Math.max(1, pyRound(deltas[i]! / tick)));
  spans.push(1);
  return { spans, tick };
}

/** Rounds halves to the even neighbour, as the reference script's round() does. */
function pyRound(x: number): number {
  const floor = Math.floor(x);
  const rest = x - floor;
  if (rest < 0.5) return floor;
  if (rest > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * What goes into each field period of the output.
 *
 * marks: per picture its mark or null; spans: how many field periods each picture lasts in the file;
 * firstGuess: for a file without any mark, the parity of its first picture.
 */
export function planSlots(marks: (Mark | null)[], spans: number[], firstGuess: Parity | null = null): Plan {
  const slots: Slot[] = [];
  const counts: Counts = { 'as-is': 0, shift: 0, black: 0, insert: 0, unmarked: 0, held: 0 };
  let want: Parity | null = null;
  let last: Mark | null = null;
  let guess = firstGuess;

  const put = (picture: number, made: Make, parityOfPicture: number) => {
    let make = made;
    if (want === null) want = parityOfPicture === UPPER || parityOfPicture === LOWER ? parityOfPicture : UPPER;
    if (make === 'as-is' && (parityOfPicture === UPPER || parityOfPicture === LOWER) && parityOfPicture !== want) make = 'shift';
    slots.push({ picture, parity: want, make });
    counts[make]++;
    want = (want ^ 1) as Parity;
  };

  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    if (mark === null) {
      counts.unmarked++;
      let parity: number;
      if (guess !== null) {                        // no marks at all: they alternate
        parity = guess;
        guess = (guess ^ 1) as Parity;
      } else {
        parity = NOLINES;                          // one lost mark: take the picture as it comes
      }
      put(i, 'as-is', parity);
    } else if (mark.kind === BLACK) {
      put(i, 'black', NOLINES);
    } else if (mark.kind === REPEAT) {
      put(i, 'as-is', mark.lines);                 // shifted when its parity is not this period's
    } else {
      const jump: boolean =
        last !== null &&
        (mark.epoch !== last.epoch || ((mark.field | last.field) & 0x80000000) !== 0 || mark.field !== (last.field + 1) % 4294967296);
      if (jump && want !== null && (mark.lines === UPPER || mark.lines === LOWER) && mark.lines !== want) {
        slots.push({ picture: i, parity: want, make: 'insert' });
        counts.insert++;
        want = (want ^ 1) as Parity;
      }
      put(i, 'as-is', mark.lines);
      last = mark;
    }
    const parity = mark !== null ? mark.lines : NOLINES;
    for (let k = 1; k < spans[i]!; k++) {          // a held sample: the same picture again
      counts.held++;
      put(i, 'as-is', parity);
    }
  }
  return { order: slots.length ? slots[0]!.parity : UPPER, slots, counts };
}

/** Two lines on what the file says about its pictures and what the output will hold. */
export function describe(marks: (Mark | null)[], spans: number[], plan: Plan): string {
  const kinds = { [FIELD]: 0, [REPEAT]: 0, [BLACK]: 0 };
  const lines = [0, 0, 0];
  let jumps = 0;
  let marked = 0;
  let last: Mark | null = null;
  for (const m of marks) {
    if (m === null) continue;
    marked++;
    kinds[m.kind]++;
    if (m.kind === FIELD) {
      lines[m.lines]!++;
      if (last !== null && (m.epoch !== last.epoch || m.field !== (last.field + 1) % 4294967296)) jumps++;
      last = m;
    }
  }
  const held = spans.reduce((a, b) => a + b, 0) - spans.length;
  const c = plan.counts;
  return (
    `${marks.length} pictures, ${marked} marked: ${kinds[FIELD]} fields (${lines[UPPER]} upper, ${lines[LOWER]} lower, ` +
    `${lines[NOLINES]} without field lines), ${kinds[REPEAT]} repeats, ${kinds[BLACK]} black; ` +
    `${jumps} places where the field numbers do not count on; ${held} held field periods\n` +
    `output: ${plan.order === UPPER ? 'upper' : 'lower'} field first, ${c['as-is']} periods as recorded, ` +
    `${c.shift} moved half a line, ${c.insert} put in at a cut, ${c.black} black`
  );
}
