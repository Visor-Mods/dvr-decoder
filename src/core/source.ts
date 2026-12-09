/** Bytes of a file, read synchronously: a File through FileReaderSync in the worker, a file descriptor in Node. */
export interface ByteSource {
  readonly size: number;
  /** `length` bytes at `offset`. The result may be a view that the next read overwrites. */
  read(offset: number, length: number): Uint8Array;
}

/** An error whose message is meant for the person who dropped the file. */
export class RecordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordingError';
  }
}

/** Reads through a window, so that many small reads in file order cost one read of the file. */
export class WindowedSource implements ByteSource {
  readonly size: number;
  private readonly inner: ByteSource;
  private readonly span: number;
  private window: Uint8Array = new Uint8Array(0);
  private at = 0;

  constructor(inner: ByteSource, span = 4 << 20) {
    this.inner = inner;
    this.size = inner.size;
    this.span = span;
  }

  read(offset: number, length: number): Uint8Array {
    if (offset < 0 || offset + length > this.size) {
      throw new RecordingError('This file looks truncated — try copying it from the SD card again.');
    }
    if (length > this.span) return this.inner.read(offset, length);
    if (offset < this.at || offset + length > this.at + this.window.length) {
      this.at = offset;
      this.window = this.inner.read(offset, Math.min(this.span, this.size - offset));
    }
    return this.window.subarray(offset - this.at, offset - this.at + length);
  }
}
