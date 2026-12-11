/** Messages exchanged between the page and a conversion worker. One worker converts one recording. */

/** Folder in the origin-private file system that converted videos are written to (see src/ui/outputs.ts). */
export const OUTPUT_FOLDER = 'visor-dvr-decoder';

/** Absolute URLs for the single-threaded and multi-threaded ffmpeg.wasm cores. */
export interface CoreUrls {
  single: { js: string; wasm: string };
  threaded: { js: string; wasm: string; worker: string };
}

export interface JobRequest {
  file: File;
  /** x264 Constant Rate Factor (0 = lossless, 16 = default). */
  crf: number;
  /** Optional average bitrate in kbit/s (overrides crf when set). */
  bitrate: number | null;
  /** Maximum output size in bytes, or null for no limit. */
  maxBytes: number | null;
  /** x264 preset ('veryfast' | 'medium' | 'slow'). */
  preset: string;
  /** Encoder threads to use when cross-origin isolated. */
  threads: number;
  cores: CoreUrls;
  /**
   * Name the page has claimed in OUTPUT_FOLDER: the video is written to the file `${output}.mp4` there. Null, or a
   * browser that can't write there, keeps the video in memory, which limits how large it can get.
   */
  output: string | null;
}

/**
 * An encoding pass over the recording:
 * - `encode`: single pass (or pass 2 at chosen CRF when the recording already fits the size cap)
 * - `measure`: fast pass 1 that collects x264 2-pass stats and measures natural size
 * - `fit`: pass 2 (or retry) at a target bitrate (kbit/s) calculated to fit under `maxBytes`
 */
export type Run = { kind: 'measure' } | { kind: 'encode' } | { kind: 'fit'; bitrate: number; attempt: number };

export type JobMessage =
  /** Reading the MP4 index and SEI field marks. */
  | { type: 'reading'; done: number; total: number }
  /** Fetching and initializing ffmpeg.wasm. */
  | { type: 'loading' }
  | {
      type: 'plan';
      /** Technical two-line summary of the file's field marks and output plan. */
      summary: string;
      /** Warning shown when the file has no field marks, or null. */
      note: string | null;
      width: number;
      height: number;
      /** Output frames per second (deinterlaced field rate: 59.94 or 50). */
      rate: number;
      /** Woven frames fed into FFmpeg per pass (bwdif outputs twice as many). */
      frames: number;
      /** Duration of the recording in seconds. */
      seconds: number;
      threads: number;
    }
  /** An encoding pass has started; progress counts from zero. */
  | { type: 'run'; run: Run }
  | { type: 'progress'; frames: number }
  /** `bitrate` (kbit/s) is set when the file was fitted to `maxBytes`, otherwise null. */
  | { type: 'done'; video: Blob; name: string; bitrate: number | null }
  | { type: 'error'; message: string; log: string };
