/** Messages exchanged between the page and a conversion worker. One worker converts one recording. */
import type { SupportedCodec } from '../core/codecs.ts';

/** Absolute URLs for the single-threaded ffmpeg.wasm core (used for HEVC decode and bwdif). */
export interface CoreUrl {
  js: string;
  wasm: string;
}

export interface JobRequest {
  file: File;
  codec: SupportedCodec;
  /** Target average bitrate in kbit/s (from the quality preset or custom bitrate field). */
  bitrate: number;
  /** Maximum output size in bytes, or null for no limit. */
  maxBytes: number | null;
  core: CoreUrl;
}

/**
 * An encoding pass over the recording.
 * - `encode`: normal pass at the requested bitrate
 * - `fit`: capped pass (or retry at a lower bitrate) to stay under `maxBytes`
 */
export type Run = { kind: 'encode' } | { kind: 'fit'; bitrate: number; attempt: number };

export type JobMessage =
  /** Reading the MP4 index and SEI field marks. */
  | { type: 'reading'; done: number; total: number }
  /** Fetching and compiling ffmpeg.wasm for decoding and deinterlacing. */
  | { type: 'loading' }
  | {
      type: 'plan';
      /** Technical two-line summary of the file's field marks and output plan. */
      summary: string;
      /** Warning shown when the file has no field marks, or null. */
      note: string | null;
      width: number;
      height: number;
      /** Output frames per second. */
      rate: number;
      /** Total deinterlaced output frames per encoding pass. */
      frames: number;
      /** Duration of the recording in seconds. */
      seconds: number;
    }
  /** An encoding pass has started; progress counts from zero. */
  | { type: 'run'; run: Run }
  | { type: 'progress'; frames: number }
  /** `bitrate` (kbit/s) is set when the bitrate had to be capped to fit `maxBytes`, otherwise null. */
  | { type: 'done'; video: Blob; name: string; bitrate: number | null }
  | { type: 'error'; message: string; log: string };
