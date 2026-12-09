/**
 * Converts one Visor DVR recording to deinterlaced progressive MP4:
 *   1. TypeScript parses the MP4 index and SEI field marks and plans the field order.
 *   2. Single-threaded ffmpeg.wasm decodes HEVC field batches and runs bwdif in small overlapping chunks
 *      (1-frame overlap on each side makes chunked bwdif bit-identical to full-stream bwdif).
 *   3. Native WebCodecs VideoEncoder encodes the progressive frames to H.264, H.265, or AV1.
 *   4. TypeScript muxes the chunks into a faststart MP4 with aspect ratio and color tags.
 */
import { DEFAULT_SETTINGS, outputName, rates } from '../core/args.ts';
import { encoderConfig, videoColorSpace } from '../core/codecs.ts';
import { prepare } from '../core/convert.ts';
import { fitBitrate, lowerBitrate, LOWEST_BITRATE } from '../core/fit.ts';
import { UPPER } from '../core/marks.ts';
import { muxMp4, type MuxSample } from '../core/mux.ts';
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

/** Interlaced frames deinterlaced per bwdif batch (~0.8s = 48 progressive output frames). */
const BWDIF_CHUNK = 24;
/** Max frames queued inside VideoEncoder before waiting for dequeue backpressure. */
const MAX_ENCODE_QUEUE = 8;

const megabytes = (bytes: number) => `${Number((bytes / 1e6).toFixed(2))} MB`;
const clock = (seconds: number) => `${Math.floor(Math.round(seconds) / 60)}:${String(Math.round(seconds) % 60).padStart(2, '0')}`;

const log: string[] = [];
const logger = (who: string) => (line: { message: string }) => {
  if (line.message === 'Aborted()') return;
  log.push(`${who}: ${line.message}`);
  if (log.length > 60) log.shift();
};

function copyBytes(source: AllowSharedBufferSource): Uint8Array {
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
  return new Uint8Array(source).slice();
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

/** Decodes one GOP batch of raw HEVC field pictures into planar 4:2:0 bytes. */
function decoderOf(start: () => Core, recording: Recording, source: ByteSource, pictureSize: number): (batch: Batch) => Uint8Array {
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
    if (pictures.length < batch.count * pictureSize) pictures = new Uint8Array(batch.count * pictureSize);
    filled = 0;
    core.FS.writeFile('/batch.hevc', batchStream(recording, source, batch), { canOwn: true });
    const status = core.exec(
      '-v', 'error', '-f', 'hevc', '-i', '/batch.hevc', '-map', '0:v:0', '-fps_mode', 'passthrough',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '/pictures',
    );
    core.reset();
    core.FS.unlink('/batch.hevc');
    if (status !== 0) throw new RecordingError(`Couldn't decode frames ${batch.first + 1}–${batch.first + batch.count}.`);
    if (filled !== batch.count * pictureSize) {
      throw new RecordingError(`Decoded ${Math.floor(filled / pictureSize)} frames, but the file header lists ${batch.count}.`);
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
): (inputFrames: Uint8Array[], dropHead: number, keep: number) => Uint8Array {
  let core: Core | null = null;
  let runs = 0;
  let inList: Uint8Array[] = [];
  let inIndex = 0;
  let inOffset = 0;
  let outBuf = new Uint8Array(BWDIF_CHUNK * 2 * frameSize);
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
      throw new Error(`Deinterlacer produced ${Math.floor(outWritten / frameSize)} frames instead of ${keep}.`);
    }
    return outBuf.subarray(0, needBytes);
  };
}

async function convert(job: JobRequest): Promise<void> {
  if (typeof VideoEncoder === 'undefined') {
    throw new RecordingError("Your browser doesn't support WebCodecs video encoding.");
  }

  const source = new WindowedSource(new BlobSource(job.file));
  let told = 0;
  const recording = openRecording(source, (done, total) => {
    const now = performance.now();
    if (now - told < 100) return;
    told = now;
    scope.postMessage({ type: 'reading', done, total });
  });

  scope.postMessage({ type: 'loading' });
  const startCore = await loadSingle(job.core.js, job.core.wasm);

  const pictureSize = (recording.width * recording.height * 3) / 2;
  const conversion = prepare(recording, DEFAULT_SETTINGS, decoderOf(startCore, recording, source, pictureSize));
  const { fields } = conversion;
  const width = recording.width;
  const height = 2 * recording.height;
  const timescale = recording.track.timescale;
  const tick = recording.tick;
  const fieldRate = timescale / tick;
  const interlacedCount = conversion.frames().frames;
  const totalOutputFrames = interlacedCount * 2;
  const seconds = totalOutputFrames / fieldRate;
  const parity = conversion.plan.order === UPPER ? 'tff' : 'bff';
  const deinterlace = deinterlacerOf(startCore, width, height, fields.frameSize, rates(recording).frame, parity);
  const colorSpace = videoColorSpace(recording.colour);
  const keyInterval = Math.max(1, Math.round(fieldRate * 2));

  scope.postMessage({
    type: 'plan',
    summary: conversion.summary,
    note: conversion.guess
      ? `No field marks found in this recording. Assuming alternating fields starting with the ${conversion.guess.parity === UPPER ? 'upper' : 'lower'} field (${Math.abs(conversion.guess.votes)} of ${conversion.guess.pairs} pairs agreed) — if any frames were repeated or dropped, the field order may flip after that point.`
      : null,
    width,
    height,
    rate: fieldRate,
    frames: totalOutputFrames,
    seconds,
  });

  /** Runs one full deinterlace + WebCodecs encode + MP4 mux pass at `bitrateKbps`. */
  const encodePass = async (run: Run, bitrateKbps: number): Promise<Blob> => {
    scope.postMessage({ type: 'run', run });
    const samples: MuxSample[] = [];
    const indexByTimestamp = new Map<number, number>();
    let description: Uint8Array | null = null;
    let encodeError: Error | null = null;
    let wakeDequeue: (() => void) | null = null;

    const encoder = new VideoEncoder({
      output(chunk, metadata) {
        if (!description && metadata?.decoderConfig?.description) {
          description = copyBytes(metadata.decoderConfig.description);
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const frameIndex = indexByTimestamp.get(chunk.timestamp) ?? Math.round((chunk.timestamp * timescale) / (tick * 1_000_000));
        samples.push({ data, key: chunk.type === 'key', pts: frameIndex * tick, duration: tick });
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
          codec: job.codec.id,
          codecString: job.codec.codecString,
          width,
          height,
          bitrateKbps,
          framerate: fieldRate,
          bitrateMode: job.codec.bitrateMode,
          latencyMode: job.codec.latencyMode,
        }),
      );

      const frameSource = conversion.frames();
      const frameSize = fields.frameSize;
      // Pool of BWDIF_CHUNK core frame buffers plus 1 previous-overlap and 1 lookahead buffer.
      const corePool = Array.from({ length: BWDIF_CHUNK }, () => new Uint8Array(frameSize));
      let prevBuf = new Uint8Array(frameSize);
      let hasPrev = false;
      let nextBuf = new Uint8Array(frameSize);
      let hasNext = frameSource.next(nextBuf);

      let outputIndex = 0;
      const frameDurationUs = Math.round((tick * 1_000_000) / timescale);

      while (hasNext) {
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

        const deinterlaced = deinterlace(inputList, hasPrev ? 2 : 0, count * 2);

        // Remember the last core frame of this chunk as prevBuf for the next chunk.
        prevBuf.set(corePool[count - 1]!);
        hasPrev = true;

        for (let f = 0; f < count * 2; f++) {
          while (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE && !encodeError) {
            await new Promise<void>((resolve) => {
              wakeDequeue = resolve;
            });
          }
          if (encodeError) throw encodeError;

          const timestamp = Math.round((outputIndex * tick * 1_000_000) / timescale);
          indexByTimestamp.set(timestamp, outputIndex);
          const slice = deinterlaced.subarray(f * frameSize, (f + 1) * frameSize);
          const vf = new VideoFrame(slice, {
            format: 'I420',
            codedWidth: width,
            codedHeight: height,
            timestamp,
            duration: frameDurationUs,
            colorSpace,
          });
          encoder.encode(vf, { keyFrame: outputIndex % keyInterval === 0 });
          vf.close();
          outputIndex++;

          const now = performance.now();
          if (now - told >= 100 || outputIndex === totalOutputFrames) {
            told = now;
            scope.postMessage({ type: 'progress', frames: outputIndex });
          }
        }
      }

      if (encodeError) throw encodeError;
      await encoder.flush();
      if (encodeError) throw encodeError;
    } finally {
      if (encoder.state !== 'closed') encoder.close();
    }

    if (samples.length !== totalOutputFrames) {
      throw new Error(`Encoder produced ${samples.length} of ${totalOutputFrames} frames.`);
    }

    const video = muxMp4(
      {
        codec: job.codec.id,
        codecString: job.codec.codecString,
        width,
        height,
        timescale,
        sar: [2 * recording.sar[0], recording.sar[1]],
        colour: recording.colour,
        description,
      },
      samples,
    );
    if (!video.size) throw new Error('Encoder produced an empty file.');
    return video;
  };

  const limit = job.maxBytes;
  let video: Blob;
  let fitted: number | null = null;

  if (limit === null) {
    video = await encodePass({ kind: 'encode' }, job.bitrate);
  } else {
    const room = fitBitrate(limit, totalOutputFrames, seconds);
    if (room === null) throw new RecordingError(`${megabytes(limit)} is too small for a ${clock(seconds)} recording.`);

    const capped = job.bitrate > room;
    let bitrate = Math.min(job.bitrate, room);
    let result: Blob | null = null;

    for (let attempt = 1; attempt <= 4; attempt++) {
      const run: Run = attempt === 1 && !capped ? { kind: 'encode' } : { kind: 'fit', bitrate, attempt };
      const candidate = await encodePass(run, bitrate);
      if (candidate.size <= limit) {
        result = candidate;
        fitted = capped || attempt > 1 ? bitrate : null;
        break;
      }
      bitrate = lowerBitrate(bitrate, candidate.size, limit);
      if (bitrate < LOWEST_BITRATE) throw new RecordingError(`Can't compress this recording down to ${megabytes(limit)}.`);
    }
    if (!result) throw new RecordingError(`Couldn't get the file size under ${megabytes(limit)}.`);
    video = result;
  }

  scope.postMessage({ type: 'done', video, name: outputName(job.file.name), bitrate: fitted });
}

scope.onmessage = (event) => {
  convert(event.data).catch((error: unknown) => {
    const message = error instanceof RecordingError ? error.message : error instanceof Error ? error.message : String(error);
    scope.postMessage({ type: 'error', message, log: log.join('\n') });
  });
};
