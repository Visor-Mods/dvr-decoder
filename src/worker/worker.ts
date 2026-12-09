/**
 * Converts one Visor DVR recording to deinterlaced progressive MP4:
 *   1. TypeScript parses the MP4 index and SEI field marks and plans the field order.
 *   2. Single-threaded ffmpeg.wasm decodes HEVC field batches and runs bwdif in small overlapping chunks
 *      (1-frame overlap on each side makes chunked bwdif bit-identical to full-stream bwdif).
 *   3. Native WebCodecs VideoEncoder encodes the progressive frames to H.264, H.265, or AV1.
 *   4. TypeScript muxes the chunks into a faststart MP4 with aspect ratio and color tags.
 */
import { DEFAULT_SETTINGS, outputName, rates } from '../core/args.ts';
import { encoderConfig, type SupportedCodec, videoColorSpace } from '../core/codecs.ts';
import { prepare } from '../core/convert.ts';
import { containerBytes, fitBitrate, lowerBitrate, LOWEST_BITRATE } from '../core/fit.ts';
import { formatClock, formatLimitMegabytes } from '../core/format.ts';
import type { FrameSource } from '../core/frames.ts';
import { UPPER } from '../core/marks.ts';
import { muxMp4, type MuxSample } from '../core/mux.ts';
import type { Parity } from '../core/plan.ts';
import { type Batch, batchStream, openRecording, type Recording } from '../core/recording.ts';
import { type ByteSource, RecordingError, WindowedSource } from '../core/source.ts';
import { type Core, loadSingle, readDevice, RUNS_PER_INSTANCE, writeDevice } from './ffmpeg.ts';
import type { JobMessage, JobRequest, Run } from './protocol.ts';

declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<JobRequest>) => void) | null;
  postMessage(message: JobMessage): void;
};

const BWDIF_CHUNK = 24;            // interlaced frames per bwdif batch (~0.8 s = 48 progressive frames)
const BWDIF_FIELDS_PER_FRAME = 2;  // bwdif mode=send_field outputs 2 progressive frames per interlaced frame
const MAX_ENCODE_QUEUE = 8;        // VideoEncoder queue depth limit before awaiting dequeue backpressure
const MAX_LOG_LINES = 60;          // tail length of FFmpeg stderr kept for error details
const PROGRESS_INTERVAL_MS = 100;  // minimum gap between progress postMessages
const KEYFRAME_INTERVAL_SECONDS = 2;
const MAX_FIT_ATTEMPTS = 4;        // max size-cap encoding attempts before giving up
const MAX_ABORT_PROJECTION = 4;    // cap early-abort overshoot projection so a spike doesn't collapse bitrate
const US_PER_SECOND = 1_000_000;   // WebCodecs timestamps use microseconds

const log: string[] = [];
const logger = (who: string) => (line: { message: string }) => {
  if (line.message === 'Aborted()') return;
  log.push(`${who}: ${line.message}`);
  if (log.length > MAX_LOG_LINES) log.shift();
};

function copyBytes(source: AllowSharedBufferSource): Uint8Array {
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
  }
  return new Uint8Array(source).slice();
}

function formatNoMarksNote(guess: { parity: Parity; votes: number; pairs: number }): string {
  const firstField = guess.parity === UPPER ? 'upper' : 'lower';
  const margin = Math.abs(guess.votes);
  return (
    `No field marks found in this recording. Assuming alternating fields starting with the ${firstField} field ` +
    `(${margin} of ${guess.pairs} pairs agreed) — if any frames were repeated or dropped, the field order may flip after that point.`
  );
}

class BlobSource implements ByteSource {
  readonly size: number;
  private readonly blob: Blob;
  private readonly reader = new FileReaderSync();

  constructor(blob: Blob) {
    this.blob = blob;
    this.size = blob.size;
  }

  read(offset: number, length: number): Uint8Array {
    return new Uint8Array(this.reader.readAsArrayBuffer(this.blob.slice(offset, offset + length)));
  }
}

type DeinterlaceFn = (inputFrames: Uint8Array[], dropHead: number, keep: number) => Uint8Array;

/** Decodes one GOP batch of raw HEVC field pictures into planar 4:2:0 bytes. */
function decoderOf(
  start: () => Core,
  recording: Recording,
  source: ByteSource,
  pictureSize: number,
): (batch: Batch) => Uint8Array {
  let pictures = new Uint8Array(0);
  let filled = 0;
  let core: Core | null = null;
  let runs = 0;

  return (batch) => {
    if (!core || runs >= RUNS_PER_INSTANCE) {
      core = start();
      core.setLogger(logger('decoder'));
      writeDevice(core, '/pictures', (from) => {
        if (filled + from.length <= pictures.length) pictures.set(from, filled);
        filled += from.length;
      });
      runs = 0;
    }
    runs++;
    if (pictures.length < batch.count * pictureSize) {
      pictures = new Uint8Array(batch.count * pictureSize);
    }
    filled = 0;

    core.FS.writeFile('/batch.hevc', batchStream(recording, source, batch), { canOwn: true });
    const status = core.exec(
      '-v', 'error', '-f', 'hevc', '-i', '/batch.hevc', '-map', '0:v:0', '-fps_mode', 'passthrough',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '/pictures',
    );
    core.reset();
    core.FS.unlink('/batch.hevc');

    if (status !== 0) {
      throw new RecordingError(`Couldn't decode frames ${batch.first + 1}–${batch.first + batch.count}.`);
    }
    if (filled !== batch.count * pictureSize) {
      const got = Math.floor(filled / pictureSize);
      throw new RecordingError(`Decoded ${got} frames, but the file header lists ${batch.count}.`);
    }
    return pictures.subarray(0, filled);
  };
}

/**
 * Runs FFmpeg's bwdif filter on a small chunk of woven interlaced frames and returns only the kept
 * deinterlaced frames (stripping overlap frames on each side).
 */
function deinterlacerOf(
  start: () => Core,
  width: number,
  height: number,
  frameSize: number,
  frameRate: string,
  parity: 'tff' | 'bff',
): DeinterlaceFn {
  let core: Core | null = null;
  let runs = 0;
  let inList: Uint8Array[] = [];
  let inIndex = 0;
  let inOffset = 0;
  let outBuf = new Uint8Array(BWDIF_CHUNK * BWDIF_FIELDS_PER_FRAME * frameSize);
  let outSkip = 0;
  let outLimit = 0;
  let outWritten = 0;
  let totalSeen = 0;

  return (inputFrames, dropHead, keep) => {
    if (!core || runs >= RUNS_PER_INSTANCE) {
      core = start();
      core.setLogger(logger('bwdif'));
      readDevice(core, '/in', (into) => {
        while (inIndex < inList.length && inOffset >= inList[inIndex]!.length) {
          inIndex++;
          inOffset = 0;
        }
        if (inIndex >= inList.length) return 0;
        const src = inList[inIndex]!;
        const n = Math.min(into.length, src.length - inOffset);
        into.set(src.subarray(inOffset, inOffset + n));
        inOffset += n;
        return n;
      });
      writeDevice(core, '/out', (from) => {
        const startByte = totalSeen;
        totalSeen += from.length;
        const copyFrom = Math.max(startByte, outSkip);
        const copyTo = Math.min(totalSeen, outLimit);
        if (copyTo > copyFrom) {
          outBuf.set(from.subarray(copyFrom - startByte, copyTo - startByte), copyFrom - outSkip);
          outWritten += copyTo - copyFrom;
        }
      });
      runs = 0;
    }
    runs++;

    const needBytes = keep * frameSize;
    if (outBuf.length < needBytes) outBuf = new Uint8Array(needBytes);
    inList = inputFrames;
    inIndex = 0;
    inOffset = 0;
    outSkip = dropHead * frameSize;
    outLimit = outSkip + needBytes;
    outWritten = 0;
    totalSeen = 0;

    const status = core.exec(
      '-v', 'error',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${width}x${height}`, '-framerate', frameRate,
      '-i', '/in',
      '-vf', `setfield=${parity},bwdif=mode=send_field:parity=${parity}:deint=all`,
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '/out',
    );
    core.reset();
    if (status !== 0) throw new Error('FFmpeg bwdif filter exited with an error.');
    if (outWritten !== needBytes) {
      const got = Math.floor(outWritten / frameSize);
      throw new Error(`Deinterlacer produced ${got} frames instead of ${keep}.`);
    }
    return outBuf.subarray(0, needBytes);
  };
}

interface EncodePassContext {
  codec: SupportedCodec;
  recording: Recording;
  width: number;
  height: number;
  frameSize: number;
  totalOutputFrames: number;
  fieldRate: number;
  colorSpace: VideoColorSpaceInit;
  deinterlace: DeinterlaceFn;
  openFrames: () => FrameSource;
  onProgress: (frames: number) => void;
}

type EncodePassResult = { ok: true; video: Blob } | { ok: false; projectedBytes: number };

/** Runs one full chunked-bwdif + WebCodecs VideoEncoder + MP4 mux pass at `bitrateKbps`. */
async function encodePass(
  ctx: EncodePassContext,
  run: Run,
  bitrateKbps: number,
  bitrateMode: VideoEncoderBitrateMode,
  maxBytes: number | null,
): Promise<EncodePassResult> {
  scope.postMessage({ type: 'run', run });

  const { timescale } = ctx.recording.track;
  const { tick } = ctx.recording;
  const keyInterval = Math.max(1, Math.round(ctx.fieldRate * KEYFRAME_INTERVAL_SECONDS));
  const frameDurationUs = Math.round((tick * US_PER_SECOND) / timescale);
  const overheadBytes = containerBytes(ctx.totalOutputFrames);

  const samples: MuxSample[] = [];
  const indexByTimestamp = new Map<number, number>();
  let description: Uint8Array | null = null;
  let encodeError: Error | null = null;
  let encodedBytes = 0;
  let abortedOverLimit = false;
  let wakeDequeue: (() => void) | null = null;

  const encoder = new VideoEncoder({
    output(chunk, metadata) {
      if (abortedOverLimit) return;
      if (!description && metadata?.decoderConfig?.description) {
        description = copyBytes(metadata.decoderConfig.description);
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const fallbackIndex = Math.round((chunk.timestamp * timescale) / (tick * US_PER_SECOND));
      const frameIndex = indexByTimestamp.get(chunk.timestamp) ?? fallbackIndex;
      samples.push({ data, key: chunk.type === 'key', pts: frameIndex * tick, duration: tick });
      encodedBytes += data.length;
      if (maxBytes !== null && encodedBytes + overheadBytes > maxBytes) {
        abortedOverLimit = true;
        wakeDequeue?.();
      }
    },
    error(err) {
      encodeError = err instanceof Error ? err : new Error(String(err));
      wakeDequeue?.();
    },
  });
  encoder.ondequeue = () => {
    const wake = wakeDequeue;
    wakeDequeue = null;
    wake?.();
  };

  try {
    encoder.configure(
      encoderConfig({
        codec: ctx.codec.id,
        codecString: ctx.codec.codecString,
        width: ctx.width,
        height: ctx.height,
        bitrateKbps,
        framerate: ctx.fieldRate,
        bitrateMode,
        latencyMode: ctx.codec.latencyMode,
      }),
    );

    const frameSource = ctx.openFrames();
    const { frameSize } = ctx;
    // Pool of BWDIF_CHUNK core frame buffers plus 1 previous-overlap and 1 lookahead buffer.
    const corePool = Array.from({ length: BWDIF_CHUNK }, () => new Uint8Array(frameSize));
    const prevBuf = new Uint8Array(frameSize);
    let hasPrev = false;
    let nextBuf = new Uint8Array(frameSize);
    let hasNext = frameSource.next(nextBuf);
    let outputIndex = 0;

    while (hasNext && !abortedOverLimit) {
      if (encodeError) throw encodeError;

      let count = 0;
      while (count < BWDIF_CHUNK && hasNext) {
        // Swap nextBuf into corePool[count] so we never copy frame bytes unnecessarily.
        const slot = corePool[count]!;
        corePool[count] = nextBuf;
        nextBuf = slot;
        count++;
        hasNext = frameSource.next(nextBuf);
      }

      const inputList: Uint8Array[] = [];
      if (hasPrev) inputList.push(prevBuf);
      for (let i = 0; i < count; i++) inputList.push(corePool[i]!);
      if (hasNext) inputList.push(nextBuf);

      const dropHead = hasPrev ? BWDIF_FIELDS_PER_FRAME : 0;
      const keep = count * BWDIF_FIELDS_PER_FRAME;
      const deinterlaced = ctx.deinterlace(inputList, dropHead, keep);

      prevBuf.set(corePool[count - 1]!);
      hasPrev = true;

      for (let f = 0; f < keep && !abortedOverLimit; f++) {
        while (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE && !encodeError && !abortedOverLimit) {
          await new Promise<void>((resolve) => {
            wakeDequeue = resolve;
          });
        }
        if (encodeError) throw encodeError;
        if (abortedOverLimit) break;

        const timestamp = Math.round((outputIndex * tick * US_PER_SECOND) / timescale);
        indexByTimestamp.set(timestamp, outputIndex);
        const slice = deinterlaced.subarray(f * frameSize, (f + 1) * frameSize);
        const vf = new VideoFrame(slice, {
          format: 'I420',
          codedWidth: ctx.width,
          codedHeight: ctx.height,
          timestamp,
          duration: frameDurationUs,
          colorSpace: ctx.colorSpace,
        });
        encoder.encode(vf, { keyFrame: outputIndex % keyInterval === 0 });
        vf.close();
        outputIndex++;
        ctx.onProgress(outputIndex);
      }
    }

    if (encodeError) throw encodeError;
    if (!abortedOverLimit) {
      await encoder.flush();
      if (encodeError) throw encodeError;
    }
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }

  if (abortedOverLimit && maxBytes !== null) {
    const doneShare = Math.max(samples.length, 1) / ctx.totalOutputFrames;
    const rawProjected = Math.round(encodedBytes / doneShare) + overheadBytes;
    const projectedBytes = Math.min(rawProjected, maxBytes * MAX_ABORT_PROJECTION);
    return { ok: false, projectedBytes };
  }

  if (samples.length !== ctx.totalOutputFrames) {
    throw new Error(`Encoder produced ${samples.length} of ${ctx.totalOutputFrames} frames.`);
  }

  const video = muxMp4(
    {
      codec: ctx.codec.id,
      codecString: ctx.codec.codecString,
      width: ctx.width,
      height: ctx.height,
      timescale,
      sar: [2 * ctx.recording.sar[0], ctx.recording.sar[1]],
      colour: ctx.recording.colour,
      description,
    },
    samples,
  );
  if (!video.size) throw new Error('Encoder produced an empty file.');
  return { ok: true, video };
}

async function convert(job: JobRequest): Promise<void> {
  if (typeof VideoEncoder === 'undefined') {
    throw new RecordingError("Your browser doesn't support WebCodecs video encoding.");
  }

  const source = new WindowedSource(new BlobSource(job.file));
  let lastReported = 0;
  const recording = openRecording(source, (done, total) => {
    const now = performance.now();
    if (now - lastReported < PROGRESS_INTERVAL_MS) return;
    lastReported = now;
    scope.postMessage({ type: 'reading', done, total });
  });

  scope.postMessage({ type: 'loading' });
  const startCore = await loadSingle(job.core.js, job.core.wasm);

  const pictureSize = (recording.width * recording.height * 3) / 2;
  const conversion = prepare(recording, DEFAULT_SETTINGS, decoderOf(startCore, recording, source, pictureSize));
  const width = recording.width;
  const height = 2 * recording.height;
  const fieldRate = recording.track.timescale / recording.tick;
  const totalOutputFrames = conversion.frames().frames * BWDIF_FIELDS_PER_FRAME;
  const seconds = totalOutputFrames / fieldRate;
  const parity = conversion.plan.order === UPPER ? 'tff' : 'bff';
  const note = conversion.guess ? formatNoMarksNote(conversion.guess) : null;

  scope.postMessage({
    type: 'plan',
    summary: conversion.summary,
    note,
    width,
    height,
    rate: fieldRate,
    frames: totalOutputFrames,
    seconds,
  });

  const passCtx: EncodePassContext = {
    codec: job.codec,
    recording,
    width,
    height,
    frameSize: conversion.fields.frameSize,
    totalOutputFrames,
    fieldRate,
    colorSpace: videoColorSpace(recording.colour),
    deinterlace: deinterlacerOf(startCore, width, height, conversion.fields.frameSize, rates(recording).frame, parity),
    openFrames: () => conversion.frames(),
    onProgress: (frames) => {
      const now = performance.now();
      if (now - lastReported < PROGRESS_INTERVAL_MS && frames !== totalOutputFrames) return;
      lastReported = now;
      scope.postMessage({ type: 'progress', frames });
    },
  };

  const outName = outputName(job.file.name);
  const limit = job.maxBytes;

  if (limit === null) {
    const result = await encodePass(passCtx, { kind: 'encode' }, job.bitrate, job.codec.bitrateMode, null);
    if (!result.ok) throw new Error('Uncapped encode pass aborted unexpectedly.');
    scope.postMessage({ type: 'done', video: result.video, name: outName, bitrate: null });
    return;
  }

  const room = fitBitrate(limit, totalOutputFrames, seconds);
  if (room === null) {
    throw new RecordingError(`${formatLimitMegabytes(limit)} is too small for a ${formatClock(seconds)} recording.`);
  }

  const capped = job.bitrate > room;
  let bitrate = Math.min(job.bitrate, room);

  for (let attempt = 1; attempt <= MAX_FIT_ATTEMPTS; attempt++) {
    const fitting = capped || attempt > 1;
    const run: Run = fitting ? { kind: 'fit', bitrate, attempt } : { kind: 'encode' };
    // Use CBR whenever the limit is actively constraining bitrate so single-pass output stays under the cap.
    const mode = fitting ? job.codec.fitBitrateMode : job.codec.bitrateMode;
    const result = await encodePass(passCtx, run, bitrate, mode, limit);
    if (result.ok && result.video.size <= limit) {
      const fitted = fitting ? bitrate : null;
      scope.postMessage({ type: 'done', video: result.video, name: outName, bitrate: fitted });
      return;
    }
    const measuredBytes = result.ok ? result.video.size : result.projectedBytes;
    bitrate = lowerBitrate(bitrate, measuredBytes, limit);
    if (bitrate < LOWEST_BITRATE) {
      throw new RecordingError(`Can't compress this recording down to ${formatLimitMegabytes(limit)}.`);
    }
  }

  throw new RecordingError(`Couldn't get the file size under ${formatLimitMegabytes(limit)}.`);
}

scope.onmessage = (event) => {
  convert(event.data).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ type: 'error', message, log: log.join('\n') });
  });
};
