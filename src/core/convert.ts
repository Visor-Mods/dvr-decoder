/** From an opened recording to the frames for the encoder: the steps both the browser and the tests take. */
import { encodeArgs, type EncodeSettings, type Pass } from './args.ts';
import { Fields } from './fields.ts';
import { BatchedPictures, FrameSource, guessFirstParity } from './frames.ts';
import { UPPER } from './marks.ts';
import { describe, type Parity, type Plan, planSlots } from './plan.ts';
import type { Batch, Recording } from './recording.ts';

export interface Conversion {
  fields: Fields;
  plan: Plan;
  /** The frames from the first one on. Every run of the encoder takes its own. */
  frames(): FrameSource;
  /** What the file says about its pictures and what the output will hold, two lines. */
  summary: string;
  /** Set when the file has no marks and the field order was taken from the pictures. */
  guess: { parity: Parity; votes: number; pairs: number } | null;
  /** Arguments for ffmpeg; see encodeArgs. */
  args(input: string, output: string, pass?: Pass): string[];
}

/** `decode` returns the pictures of a batch as planar 4:2:0, one after the other. */
export function prepare(recording: Recording, settings: EncodeSettings, decode: (batch: Batch) => Uint8Array): Conversion {
  const fields = new Fields(recording.width, recording.height);
  const store = new BatchedPictures(recording, fields, decode);
  const guess = recording.marks.some((m) => m !== null) ? null : guessFirstParity(fields, store, recording.pictures);
  const plan = planSlots(recording.marks, recording.spans, guess ? guess.parity : null);
  return {
    fields,
    plan,
    frames: () => new FrameSource(fields, plan, settings.mode, store),
    summary: describe(recording.marks, recording.spans, plan),
    guess,
    args: (input, output, pass) => encodeArgs(recording, plan, settings, input, output, pass ?? null),
  };
}

/** The sentence the reference script prints for a file without marks. */
export function guessNote(guess: NonNullable<Conversion['guess']>): string {
  return (
    `no field marks in this file: taking the fields as alternating, first picture ${guess.parity === UPPER ? 'upper' : 'lower'} ` +
    `(${Math.abs(guess.votes)} of ${guess.pairs} pairs more one way than the other). ` +
    `Wrong from the first repeated or cut picture on, if there is one.`
  );
}
