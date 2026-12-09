/** A recording as this tool sees it: its pictures, what each one's mark says, and how to hand them to a decoder. */
import { annexB, type HvcConfig, parseHvcC, parseSpsVui } from './hevc.ts';
import { type Mark, MarkReader } from './marks.ts';
import { readVideoTrack, type VideoTrack } from './mp4.ts';
import { spansOf } from './plan.ts';
import { type ByteSource, RecordingError } from './source.ts';

/** Pictures decoded at a time, when key pictures allow it: ~28 MB of 640x240 YUV420p fields. */
const BATCH_PICTURES = 120;
/** A GOP longer than this is rejected so decoding stays within browser Wasm memory. */
const MAX_RUN = 1800;

const NTSC_FIELD_HEIGHT = 240;
const PAL_FIELD_HEIGHT = 288;
const NTSC_FRAME_HEIGHT = 480;
const PAL_FRAME_HEIGHT = 576;
const H273_UNSPECIFIED = 2;

/** A run of pictures that starts at a key picture. */
export interface Batch {
  first: number;
  count: number;
}

/** Colour tags as numbers of ITU-T H.273, null where the stream leaves them open. `range`: 1 limited, 2 full. */
export interface Colour {
  matrix: number | null;
  primaries: number | null;
  transfer: number | null;
  range: number;
}

export interface Recording {
  track: VideoTrack;
  config: HvcConfig;
  width: number;
  height: number;
  pictures: number;
  /** When it was made, in milliseconds since 1970: the date in the file's header. Where that holds none (null), the
   *  caller may put in the file's own date. The output is dated with it. */
  created: number | null;
  /** Per picture its mark, or null. */
  marks: (Mark | null)[];
  /** Field periods each picture lasts. */
  spans: number[];
  /** One field period, in units of `track.timescale`. */
  tick: number;
  /** Shape of a pixel of the field pictures: [horizontal, vertical]. */
  sar: [number, number];
  colour: Colour;
  batches: Batch[];
}

const CODEC_NAMES: Record<string, string> = { avc1: 'H.264', avc3: 'H.264', av01: 'AV1', vp09: 'VP9', mp4v: 'MPEG-4' };

/** Reads the file's index and every picture's mark. `progress` is called with bytes read so far and in all. */
export function openRecording(src: ByteSource, progress?: (done: number, total: number) => void): Recording {
  const track = readVideoTrack(src);
  const { width, height } = track;
  if (track.codec !== 'hvc1' && track.codec !== 'hev1') {
    const codecName = CODEC_NAMES[track.codec] ?? track.codec;
    const looksProcessed = height === NTSC_FRAME_HEIGHT || height === PAL_FRAME_HEIGHT;
    const message = looksProcessed
      ? `Expected a raw HEVC recording from the goggles, but got ${codecName} video — this file looks like it's already been processed.`
      : `Expected a raw HEVC recording from the goggles, but got ${codecName} video.`;
    throw new RecordingError(message);
  }
  if (height !== NTSC_FIELD_HEIGHT && height !== PAL_FIELD_HEIGHT) {
    throw new RecordingError(`Got ${width}×${height} video, but expected raw field recordings (240 or 288 pixels tall).`);
  }
  if (!track.hvcC) throw new RecordingError("This file's video header looks corrupted.");
  if (track.reordered) {
    throw new RecordingError("This video uses reordered frames, which Visor DVR recordings don't produce.");
  }
  if (!track.sampleCount) throw new RecordingError('This file contains no video frames.');
  const config = parseHvcC(track.hvcC);

  const reader = new MarkReader(config.lengthSize);
  const last = track.sampleCount - 1;
  const total = track.offsets[last]! + track.sizes[last]!;
  for (let i = 0; i < track.sampleCount; i++) {
    if (!reader.sample(src.read(track.offsets[i]!, track.sizes[i]!))) {
      throw new RecordingError(`Frame ${i + 1} looks corrupted.`);
    }
    if (progress && (i & 255) === 0) progress(track.offsets[i]!, total);
  }
  if (reader.marks.length !== track.sampleCount) {
    throw new RecordingError(`Found ${reader.marks.length} frames in the video stream, but the MP4 lists ${track.sampleCount}.`);
  }

  const { spans, tick } = spansOf(track.deltas);
  const vui = config.sps ? parseSpsVui(config.sps) : null;
  const tag = (v: number | null | undefined) => (v === null || v === undefined || v === H273_UNSPECIFIED ? null : v);
  const colour: Colour = {
    matrix: tag(vui?.matrix),
    primaries: tag(vui?.primaries),
    transfer: tag(vui?.transfer),
    range: vui?.fullRange ? 2 : 1,
  };
  const declared = track.pasp ?? vui?.sar ?? null;
  const sar: [number, number] = declared && declared[0] > 0 && declared[1] > 0 ? declared : [1, 2];

  return { track, config, width, height, pictures: track.sampleCount, created: track.created, marks: reader.marks, spans, tick, sar, colour, batches: batchesOf(track) };
}

function batchesOf(track: VideoTrack): Batch[] {
  if (!track.sync[0]) throw new RecordingError("This recording doesn't start with a keyframe.");
  const batches: Batch[] = [];
  let first = 0;
  let count = 0;
  let run = 0;
  for (let i = 0; i < track.sampleCount; i++) {
    if (track.sync[i]) {
      if (count && count + runLength(track, i) > BATCH_PICTURES) {
        batches.push({ first, count });
        first = i;
        count = 0;
      }
      run = 0;
    }
    if (++run > MAX_RUN) throw new RecordingError('Keyframes in this file are too far apart to decode in the browser.');
    count++;
  }
  if (count) batches.push({ first, count });
  return batches;
}

/** Pictures from the key picture `at` up to the next one. */
function runLength(track: VideoTrack, at: number): number {
  let n = 1;
  while (at + n < track.sampleCount && !track.sync[at + n]) n++;
  return n;
}

/** The pictures of one batch as a stream a decoder can take: parameter sets, then the NALs behind start codes. */
export function batchStream(recording: Recording, src: ByteSource, batch: Batch): Uint8Array {
  const { track } = recording;
  const samples: Uint8Array[] = [];
  for (let i = batch.first; i < batch.first + batch.count; i++) samples.push(src.read(track.offsets[i]!, track.sizes[i]!).slice());
  return annexB(recording.config, samples);
}
