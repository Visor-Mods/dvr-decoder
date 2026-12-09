// What the tests need from the machine: a file as a ByteSource, and the installed ffmpeg as the decoder.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { Batch, Recording } from '../src/core/recording.ts';
import { batchStream } from '../src/core/recording.ts';
import type { ByteSource } from '../src/core/source.ts';

export class FileSource implements ByteSource {
  readonly size: number;
  private readonly fd: number;

  constructor(path: string) {
    this.fd = fs.openSync(path, 'r');
    this.size = fs.fstatSync(this.fd).size;
  }

  read(offset: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const n = fs.readSync(this.fd, out, got, length - got, offset + got);
      if (!n) break;
      got += n;
    }
    return out.subarray(0, got);
  }

  close(): void {
    fs.closeSync(this.fd);
  }
}

/** Decodes a batch the way the page does, with the installed ffmpeg in place of the WebAssembly one. */
export function nativeDecoder(recording: Recording, src: ByteSource): (batch: Batch) => Uint8Array {
  return (batch) => {
    const run = spawnSync('ffmpeg', ['-v', 'error', '-f', 'hevc', '-i', '-', '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], {
      input: batchStream(recording, src, batch),
      maxBuffer: 1 << 30,
    });
    if (run.status !== 0) throw new Error(`ffmpeg failed decoding a batch: ${run.stderr}`);
    return run.stdout;
  };
}
