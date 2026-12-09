/** Turns the planned field periods into frames of twice the height, pulled one at a time. */
import { Fields, LOWER, UPPER } from './fields.ts';
import type { Parity, Plan, Slot } from './plan.ts';
import type { Batch, Recording } from './recording.ts';
import { RecordingError } from './source.ts';

/**
 * deint       one full picture per field, deinterlaced by the encoder's filter (bwdif)
 * interlaced  two fields per frame, coded and flagged as interlaced
 * weave       one picture per field: that field and the one before it, not deinterlaced
 */
export type Mode = 'deint' | 'interlaced' | 'weave';

export interface PictureStore {
  /** Field picture `index` of the recording. The result is valid until the next call. */
  picture(index: number): Uint8Array;
}

/** Decodes a batch at a time, when a picture outside the one it holds is asked for. */
export class BatchedPictures implements PictureStore {
  private readonly batches: Batch[];
  private readonly size: number;
  private readonly decode: (batch: Batch) => Uint8Array;
  private held = -1;
  private data: Uint8Array = new Uint8Array(0);

  /** `decode` returns the batch's pictures one after the other, `fields.size` bytes each. */
  constructor(recording: Recording, fields: Fields, decode: (batch: Batch) => Uint8Array) {
    this.batches = recording.batches;
    this.size = fields.size;
    this.decode = decode;
  }

  picture(index: number): Uint8Array {
    let b = this.held;
    if (b < 0 || index < this.batches[b]!.first || index >= this.batches[b]!.first + this.batches[b]!.count) {
      b = b >= 0 && b + 1 < this.batches.length && index === this.batches[b + 1]!.first ? b + 1 : this.find(index);
      const batch = this.batches[b]!;
      const data = this.decode(batch);
      if (data.length !== batch.count * this.size) {
        throw new RecordingError(`Decoded ${Math.floor(data.length / this.size)} frames, but the file header lists ${batch.count}.`);
      }
      this.data = data;
      this.held = b;
    }
    const at = (index - this.batches[b]!.first) * this.size;
    return this.data.subarray(at, at + this.size);
  }

  private find(index: number): number {
    let lo = 0;
    let hi = this.batches.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.batches[mid]!.first <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

export class FrameSource {
  /** Frames this source gives in all. */
  readonly frames: number;
  /** Frames given so far. */
  given = 0;
  private readonly fields: Fields;
  private readonly slots: Slot[];
  private readonly mode: Mode;
  private readonly store: PictureStore;
  private at = 0;
  private hasHeld = false;
  private readonly held: Uint8Array;
  private readonly shifted: Uint8Array;
  private readonly partner: Uint8Array;

  constructor(fields: Fields, plan: Plan, mode: Mode, store: PictureStore) {
    this.fields = fields;
    this.slots = plan.slots;
    this.mode = mode;
    this.store = store;
    this.frames = mode === 'weave' ? plan.slots.length : Math.ceil(plan.slots.length / 2);
    this.held = new Uint8Array(fields.size);
    this.shifted = new Uint8Array(fields.size);
    this.partner = new Uint8Array(fields.size);
  }

  /** Writes the next frame into `out` (`fields.frameSize` bytes). False when there is none left. */
  next(out: Uint8Array): boolean {
    if (this.at >= this.slots.length) return false;
    const { fields } = this;
    const slot = this.slots[this.at++]!;
    const current = this.fieldOf(slot);
    if (this.mode === 'weave') {
      // The field of the period before goes on the other lines; the first period has none and gets its own, moved.
      let other = this.held;
      if (!this.hasHeld) {
        fields.shift(current, other_(slot.parity), this.partner);
        other = this.partner;
      }
      if (slot.parity === UPPER) fields.weave(current, other, out);
      else fields.weave(other, current, out);
      this.held.set(current);
      this.hasHeld = true;
    } else {
      // Two periods make a frame; an odd one at the end is paired with itself, moved.
      this.held.set(current);
      let second: Uint8Array;
      if (this.at < this.slots.length) {
        second = this.fieldOf(this.slots[this.at++]!);
      } else {
        fields.shift(this.held, other_(slot.parity), this.partner);
        second = this.partner;
      }
      if (slot.parity === UPPER) fields.weave(this.held, second, out);
      else fields.weave(second, this.held, out);
    }
    this.given++;
    return true;
  }

  private fieldOf(slot: Slot): Uint8Array {
    const picture = this.store.picture(slot.picture);
    if (slot.make === 'black') return this.fields.black;
    if (slot.make === 'shift' || slot.make === 'insert') {
      this.fields.shift(picture, slot.parity, this.shifted);
      return this.shifted;
    }
    return picture;
  }
}

function other_(parity: Parity): Parity {
  return parity === UPPER ? LOWER : UPPER;
}

/**
 * For a file without marks: is its first picture the upper field? Weaves pairs of pictures both ways round and
 * takes the smoother. Returns the parity, the votes (above zero: upper) and the number of pairs looked at.
 */
export function guessFirstParity(fields: Fields, store: PictureStore, pictures: number, pairs = 160): { parity: Parity; votes: number; pairs: number } {
  const { w, h } = fields;
  const luma = w * h;
  const prev = new Uint8Array(luma);
  const count = Math.min(pictures, pairs + 1);
  let votes = 0;
  for (let index = 0; index < count; index++) {
    const cur = store.picture(index);
    if (index > 0) {
      let a = 0;                                     // the earlier picture on the even lines
      let b = 0;                                     // the earlier picture on the odd lines
      for (let r = 8; r < h - 8; r += 3) {
        const r0 = r * w;
        const r1 = (r + 1) * w;
        for (let x = w >> 3; x < w - (w >> 3); x += 9) {
          a += Math.abs(prev[r0 + x]! - cur[r0 + x]!) + Math.abs(cur[r0 + x]! - prev[r1 + x]!);
          b += Math.abs(cur[r0 + x]! - prev[r0 + x]!) + Math.abs(prev[r0 + x]! - cur[r1 + x]!);
        }
      }
      const firstUpper = a < b === ((index - 1) % 2 === 0);
      votes += firstUpper ? 1 : -1;
    }
    prev.set(cur.subarray(0, luma));
  }
  return { parity: votes >= 0 ? UPPER : LOWER, votes, pairs: Math.max(0, count - 1) };
}
