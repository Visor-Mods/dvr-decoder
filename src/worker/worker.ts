/**
 * Converts one Visor DVR recording to deinterlaced progressive H.264 MP4 using two ffmpeg.wasm instances:
 *   1. TypeScript parses the MP4 index and SEI field marks and plans the field order.
 *   2. One ffmpeg.wasm instance runs bwdif + libx264 for the whole job, pulling woven frames from a virtual device.
 *   3. Whenever the encoder pulls a frame not yet buffered, the single-threaded decoder instance decodes the next
 *      GOP batch of raw HEVC fields (replacing the decoder instance every 64 runs to avoid the 165-run Wasm bug).
 *   4. With a size limit, x264 runs two passes so static/noisy sections and flight footage share the budget cleanly.
 *   5. The MP4 goes straight to a file in the origin-private file system, so its size is bounded by free disk space
 *      rather than memory (browsers without that keep it in memory, where Chrome stops at 2 GB).
 */
import { outputName } from '../core/args.ts';
import { prepare } from '../core/convert.ts';
import { containerBytes, fitBitrate, lowerBitrate, LOWEST_BITRATE } from '../core/fit.ts';
import { formatClock, formatLimitMegabytes } from '../core/format.ts';
import { UPPER } from '../core/marks.ts';
import type { Parity } from '../core/plan.ts';
import { knownDate } from '../core/mp4.ts';
import { type Batch, batchStream, openRecording, type Recording } from '../core/recording.ts';
import { type ByteSource, RecordingError, WindowedSource } from '../core/source.ts';
import { type Core, diskDevice, type DiskFile, fileBytes, loadSingle, loadThreaded, readDevice, RUNS_PER_INSTANCE, writeDevice } from './ffmpeg.ts';
import { type JobMessage, type JobRequest, OUTPUT_FOLDER, type Run } from './protocol.ts';

declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

/** FileSystemSyncAccessHandle, which only dedicated workers have. */
interface SyncAccessHandle {
  read(into: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<JobRequest>) => void) | null;
  postMessage(message: JobMessage): void;
  crossOriginIsolated?: boolean;
};

const OUTPUT = '/out.mp4';         // the MP4 ffmpeg writes, on disk or in Emscripten FS
const PASS_LOG = '/pass';          // x264 2-pass stats file prefix in Emscripten FS
const MAX_LOG_LINES = 60;          // tail length of FFmpeg stderr kept for error details
const PROGRESS_INTERVAL_MS = 100;  // minimum gap between progress postMessages
const MAX_FIT_ATTEMPTS = 4;        // max size-cap retry passes before giving up
const BWDIF_FIELDS_PER_FRAME = 2;  // bwdif mode=send_field outputs 2 progressive frames per woven frame
// Skip bitrate capping when pass 1 at chosen CRF is already well under the cap (12% safety margin).
const CRF_FITS_MARGIN = 0.88;

const log: string[] = [];
const logger = (who: string) => (line: { message: string }) => {
  if (line.message === 'Aborted()') return;
  log.push(`${who}: ${line.message}`);
  if (log.length > MAX_LOG_LINES) log.shift();
};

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

/** Where ffmpeg's MP4 ends up. */
interface Output {
  size(): number;
  /** Empties it for another encoding pass. */
  clear(): void;
  /** The finished video, after the last pass. */
  finish(): Promise<Blob>;
}

/**
 * The video as a file in the origin-private file system, written while ffmpeg encodes. Its size is limited by free
 * disk space rather than memory, and the finished file is handed to the page without being read into memory.
 */
class VideoFile implements DiskFile, Output {
  private readonly handle: FileSystemFileHandle;
  private readonly access: SyncAccessHandle;

  private constructor(handle: FileSystemFileHandle, access: SyncAccessHandle) {
    this.handle = handle;
    this.access = access;
  }

  /** Opens `${name}.mp4` in OUTPUT_FOLDER, or null where the browser can't (no OPFS, or a private window refusing it). */
  static async open(name: string): Promise<VideoFile | null> {
    try {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(OUTPUT_FOLDER, { create: true });
      const handle = await folder.getFileHandle(`${name}.mp4`, { create: true });
      const syncable = handle as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncAccessHandle> };
      const access = await syncable.createSyncAccessHandle();
      // Early implementations (Chrome before 108) answered getSize, truncate, flush and close with promises.
      if (typeof access.getSize() !== 'number') {
        access.close();
        return null;
      }
      return new VideoFile(handle, access);
    } catch {
      return null;
    }
  }

  // The multi-threaded core's memory is shared; its bytes are copied for browsers that only take unshared buffers.
  read(into: Uint8Array, at: number): number {
    if (into.buffer instanceof ArrayBuffer) return this.access.read(into, { at });
    const bytes = new Uint8Array(into.length);
    const count = this.access.read(bytes, { at });
    into.set(bytes.subarray(0, count));
    return count;
  }

  write(from: Uint8Array, at: number): number {
    try {
      return this.access.write(from.buffer instanceof ArrayBuffer ? from : from.slice(), { at });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        throw new RecordingError(
          'Your browser ran out of storage space for the converted video. Free up some disk space and try again ' +
            '(private windows get much less room).',
        );
      }
      throw error;
    }
  }

  size(): number {
    return this.access.getSize();
  }

  clear(): void {
    this.access.truncate(0);
  }

  async finish(): Promise<Blob> {
    this.access.flush();
    this.access.close();
    return this.handle.getFile();
  }
}

/** The video in the encoder's memory filesystem, where the browser can't write files: its size is limited by memory. */
function inMemory(core: Core): Output {
  return {
    size: () => fileBytes(core, OUTPUT).length,
    clear: () => core.FS.unlink(OUTPUT),
    finish: async () => {
      const bytes = fileBytes(core, OUTPUT);
      const part =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : bytes.slice();
      return new Blob([part], { type: 'video/mp4' });
    },
  };
}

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

async function loadCores(job: JobRequest): Promise<{ decoder: () => Core; encoder: Core; threads: number }> {
  const canThread = scope.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined' && job.threads > 1;
  const { single, threaded } = job.cores;
  if (canThread) {
    const [decoder, encoder] = await Promise.all([
      loadSingle(single.js, single.wasm),
      loadThreaded(threaded.js, threaded.wasm, threaded.worker),
    ]);
    return { decoder, encoder, threads: job.threads };
  }
  const decoder = await loadSingle(single.js, single.wasm);
  return { decoder, encoder: decoder(), threads: 1 };
}

async function convert(job: JobRequest): Promise<void> {
  const source = new WindowedSource(new BlobSource(job.file));
  let lastReported = 0;
  const recording = openRecording(source, (done, total) => {
    const now = performance.now();
    if (now - lastReported < PROGRESS_INTERVAL_MS) return;
    lastReported = now;
    scope.postMessage({ type: 'reading', done, total });
  });
  // A header without a date (an older recording, or the goggles' clock was not set): the file's own date stands in.
  recording.created ??= knownDate(job.file.lastModified);

  scope.postMessage({ type: 'loading' });
  const { decoder, encoder, threads } = await loadCores(job);
  encoder.setLogger(logger('encoder'));

  const pictureSize = (recording.width * recording.height * 3) / 2;
  const settings = { mode: 'deint' as const, crf: job.crf, bitrate: job.bitrate, preset: job.preset, threads };
  const conversion = prepare(recording, settings, decoderOf(decoder, recording, source, pictureSize));
  if (!conversion.plan.slots.length) {
    throw new RecordingError('This recording only contains the notice card and no footage.');
  }
  const { fields } = conversion;
  let frames = conversion.frames();
  const fieldRate = recording.track.timescale / recording.tick;
  const seconds = conversion.plan.slots.length / fieldRate;
  const note = conversion.guess ? formatNoMarksNote(conversion.guess) : null;

  scope.postMessage({
    type: 'plan',
    summary: conversion.summary,
    note,
    width: recording.width,
    height: 2 * recording.height,
    rate: fieldRate,
    frames: frames.frames,
    seconds,
    threads,
  });

  // Encoder pulls raw woven frames on demand via /frames; pass 1 writes bare H.264 to /size to measure bytes.
  const frame = new Uint8Array(fields.frameSize);
  let at = frame.length;
  let failure: unknown = null;
  readDevice(encoder, '/frames', (into) => {
    try {
      if (at >= frame.length) {
        if (!frames.next(frame)) return 0;
        at = 0;
        const now = performance.now();
        if (now - lastReported >= PROGRESS_INTERVAL_MS || frames.given === frames.frames) {
          lastReported = now;
          scope.postMessage({ type: 'progress', frames: frames.given });
        }
      }
      const n = Math.min(into.length, frame.length - at);
      into.set(frame.subarray(at, at + n));
      at += n;
      return n;
    } catch (error) {
      failure = error;
      throw error;
    }
  });

  let measured = 0;
  writeDevice(encoder, '/size', (from) => {
    measured += from.length;
  });

  const disk = job.output === null ? null : await VideoFile.open(job.output);
  if (disk) {
    diskDevice(encoder, OUTPUT, disk, (error) => {
      failure = error;
    });
  }
  const output: Output = disk ?? inMemory(encoder);

  const runEncode = (run: Run, args: string[]): boolean => {
    frames = conversion.frames();
    at = frame.length;
    scope.postMessage({ type: 'run', run });
    let status: number;
    try {
      status = encoder.exec('-y', '-v', 'warning', ...args);
    } catch (error) {
      throw failure ?? error;
    }
    encoder.reset();
    if (failure) throw failure;
    if (status !== 0) return false;
    if (frames.given !== frames.frames) {
      throw new Error(`Encoder stopped early after ${frames.given} of ${frames.frames} frames.`);
    }
    return true;
  };

  const encoderFailed = () => new Error('FFmpeg exited with an error.');
  const finish = async (fittedBitrate: number | null) => {
    const video = await output.finish();
    if (!video.size) throw new Error('FFmpeg produced an empty file.');
    scope.postMessage({ type: 'done', video, name: outputName(job.file.name), bitrate: fittedBitrate });
  };

  const limit = job.maxBytes;
  if (limit === null) {
    if (!runEncode({ kind: 'encode' }, conversion.args('/frames', OUTPUT))) throw encoderFailed();
    await finish(null);
    return;
  }

  const outputFrames = BWDIF_FIELDS_PER_FRAME * frames.frames;
  const room = fitBitrate(limit, outputFrames, seconds);
  if (room === null) {
    throw new RecordingError(`${formatLimitMegabytes(limit)} is too small for a ${formatClock(seconds)} recording.`);
  }

  // Pass 1: measure natural size and collect 2-pass x264 stats.
  measured = 0;
  if (!runEncode({ kind: 'measure' }, conversion.args('/frames', '/size', { run: 1, log: PASS_LOG }))) {
    throw encoderFailed();
  }

  // Without a custom bitrate, if pass 1 stayed comfortably under the limit, encode normally at chosen CRF.
  const naturalFits = job.bitrate === null && measured + containerBytes(outputFrames) <= limit * CRF_FITS_MARGIN;
  if (naturalFits) {
    if (!runEncode({ kind: 'encode' }, conversion.args('/frames', OUTPUT))) throw encoderFailed();
    if (output.size() <= limit) {
      await finish(null);
      return;
    }
    output.clear();
  }

  let bitrate = Math.min(job.bitrate ?? room, room);
  for (let attempt = 1; attempt <= MAX_FIT_ATTEMPTS; attempt++) {
    const pass2Args = conversion.args('/frames', OUTPUT, { run: 2, log: PASS_LOG, bitrate });
    if (!runEncode({ kind: 'fit', bitrate, attempt }, pass2Args)) {
      if (log.some((line) => line.includes('bitrate is too low'))) {
        throw new RecordingError(`Can't compress this recording down to ${formatLimitMegabytes(limit)}.`);
      }
      throw encoderFailed();
    }
    const size = output.size();
    if (size <= limit) {
      const fitted = job.bitrate === null || bitrate < job.bitrate ? bitrate : null;
      await finish(fitted);
      return;
    }
    output.clear();
    bitrate = lowerBitrate(bitrate, size, limit);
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
