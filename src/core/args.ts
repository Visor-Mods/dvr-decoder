/** The encoder's command line, and what the output is called. */
import { UPPER } from './marks.ts';
import type { Mode } from './frames.ts';
import type { Plan } from './plan.ts';
import type { Recording } from './recording.ts';

export interface EncodeSettings {
  mode: Mode;
  /** x264 quality: lower is better and larger, 0 is lossless. */
  crf: number;
  /** An average bitrate in kbit/s. When set, the encoder aims at it and crf is not used. */
  bitrate: number | null;
  /** x264 preset. */
  preset: string;
  /** Encoder threads. */
  threads: number;
}

export const DEFAULT_SETTINGS: EncodeSettings = { mode: 'deint', crf: 16, bitrate: null, preset: 'medium', threads: 1 };

/** Fields and frames per second of the output, as fractions ffmpeg takes. */
export function rates(recording: Recording): { field: string; frame: string } {
  const { timescale } = recording.track;
  return { field: `${timescale}/${recording.tick}`, frame: `${timescale}/${recording.tick * 2}` };
}

/**
 * One of the two runs that make a recording fit a size. Run 1 encodes quickly and writes what it learns about the
 * pictures to files named after `log`; its output is a bare H.264 stream, only good for its size. Run 2 reads those
 * files and spreads `bitrate` (kbit/s) over the recording, the frames being the same ones.
 */
export type Pass = { run: 1; log: string } | { run: 2; log: string; bitrate: number };

/**
 * Arguments for ffmpeg to encode the frames of a FrameSource, read as raw planar 4:2:0 from `input`, into the
 * MP4 `output`. The same as the reference script's, apart from the pixel format of the input and the threads,
 * when neither a bitrate nor a pass is given.
 */
export function encodeArgs(recording: Recording, plan: Plan, settings: EncodeSettings, input: string, output: string, pass: Pass | null = null): string[] {
  const { width, height, colour } = recording;
  const rate = rates(recording);
  const par = plan.order === UPPER ? 'tff' : 'bff';
  const sar = `setsar=${2 * recording.sar[0]}/${recording.sar[1]}`;
  // The colour tags go on the raw input as well as on the output, so that no ffmpeg converts the pixels in between.
  const tags: string[] = [];
  if (colour.matrix !== null) tags.push('-colorspace', String(colour.matrix));
  if (colour.primaries !== null) tags.push('-color_primaries', String(colour.primaries));
  if (colour.transfer !== null) tags.push('-color_trc', String(colour.transfer));
  tags.push('-color_range', String(colour.range));

  const threads = Math.max(1, settings.threads);
  // One lookahead thread: with more, x264 runs them from a pool whose calls WebAssembly rejects.
  const x264 = ['lookahead-threads=1'];
  let framerate = rate.frame;
  let filters: string;
  const extra: string[] = [];
  if (settings.mode === 'weave') {
    framerate = rate.field;
    filters = sar;
  } else if (settings.mode === 'interlaced') {
    filters = `setfield=${par},${sar}`;
    extra.push('-flags', '+ildct+ilme');
    x264.unshift(`${par}=1`);
  } else {
    filters = `setfield=${par},bwdif=mode=send_field:parity=${par}:deint=all,${sar}`;
  }
  const bitrate = pass?.run === 2 ? pass.bitrate : settings.bitrate;
  const spend = bitrate === null ? ['-crf', String(settings.crf)] : ['-b:v', `${Math.max(1, Math.round(bitrate))}k`];
  if (pass) spend.push('-pass', String(pass.run), '-passlogfile', pass.log);
  // The MP4 is dated like the recording, not with the time of converting.
  const date = recording.created === null ? [] : ['-metadata', `creation_time=${new Date(recording.created).toISOString()}`];
  return [
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${width}x${2 * height}`, '-framerate', framerate, ...tags,
    '-i', input,
    '-filter_threads', String(Math.min(threads, 4)), '-vf', filters,
    '-c:v', 'libx264', '-threads', String(threads), '-preset', settings.preset, ...spend,
    ...extra, '-x264-params', x264.join(':'),
    '-pix_fmt', 'yuv420p', ...tags, ...(pass?.run === 1 ? ['-f', 'h264'] : [...date, '-movflags', '+faststart']), output,
  ];
}

/** VISR_0007_UNPROCESSED.mp4 becomes VISR_0007.mp4; any other name gets _PROCESSED. */
export function outputName(input: string): string {
  const stem = input.replace(/\.[^./\\]*$/, '');
  const stripped = stem.replace(/[ _-]?UNPROCESSED$/i, '');
  return stripped && stripped !== stem ? `${stripped}.mp4` : `${stem}_PROCESSED.mp4`;
}
