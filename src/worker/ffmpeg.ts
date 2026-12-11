/** Minimal wrapper over @ffmpeg/core and @ffmpeg/core-mt's Emscripten modules and virtual devices. */

interface FileSystem {
  makedev(major: number, minor: number): number;
  registerDevice(device: number, operations: object): void;
  mkdev(path: string, device: number): void;
  writeFile(path: string, data: Uint8Array, options?: { canOwn?: boolean }): void;
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
  lookupPath(path: string): { node: { contents?: unknown; usedBytes?: number } };
  /** What a device throws to make the system call fail with this errno. */
  ErrnoError: new (errno: number) => Error;
}

export interface Core {
  FS: FileSystem;
  /** Runs ffmpeg with these arguments and returns its exit status. */
  exec(...args: string[]): number;
  reset(): void;
  setLogger(logger: (line: { type: string; message: string }) => void): void;
}

type Factory = (options: object) => Promise<Core>;

async function factory(js: string): Promise<Factory> {
  return ((await import(/* @vite-ignore */ js)) as { default: Factory }).default;
}

/** The core reads where its wasm/worker files live from the URL fragment. */
function located(js: string, wasm: string, worker: string): string {
  return `${js}#${btoa(JSON.stringify({ wasmURL: wasm, workerURL: worker }))}`;
}

/**
 * ffmpeg.wasm 0.12.10 hits "memory access out of bounds" on its 165th exec() in a single instance.
 * Replace long-lived decoder instances well before that using the precompiled module from loadSingle().
 */
export const RUNS_PER_INSTANCE = 64;

/**
 * Downloads and compiles @ffmpeg/core once. Calling the returned factory instantiates a fresh ready-to-use
 * Core synchronously from the compiled WebAssembly.Module (only allowed inside a Web Worker).
 */
export async function loadSingle(js: string, wasm: string): Promise<() => Core> {
  const [create, module] = await Promise.all([factory(js), WebAssembly.compileStreaming(fetch(wasm))]);
  return () => {
    let failure: unknown = null;
    const core = {
      mainScriptUrlOrBlob: located(js, wasm, ''),
      instantiateWasm(
        imports: WebAssembly.Imports,
        done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
      ) {
        const instance = new WebAssembly.Instance(module, imports);
        done(instance, module);
        return instance.exports;
      },
    } as unknown as Core;
    create(core).catch((error: unknown) => {
      failure = error;
    });
    if (typeof core.exec !== 'function' || !core.FS) {
      throw new Error(`FFmpeg failed to start${failure ? `: ${String(failure)}` : '.'}`);
    }
    return core;
  };
}

/** Starts @ffmpeg/core-mt for multi-threaded encoding (requires SharedArrayBuffer / cross-origin isolation). */
export async function loadThreaded(js: string, wasm: string, worker: string): Promise<Core> {
  return (await factory(js))({ mainScriptUrlOrBlob: located(js, wasm, worker) });
}

// Arbitrary unused Emscripten virtual character-device major number for read/write streams.
const VIRTUAL_DEVICE_MAJOR = 71;

/** Device minor numbers must be unique within each Emscripten core instance. */
const devices = new WeakMap<Core, number>();

function nextDevice(core: Core): number {
  const made = devices.get(core) ?? 0;
  devices.set(core, made + 1);
  return core.FS.makedev(VIRTUAL_DEVICE_MAJOR, made);
}

/** Creates a virtual file at `path` that streams bytes from `read` into ffmpeg. */
export function readDevice(core: Core, path: string, read: (into: Uint8Array) => number): void {
  const device = nextDevice(core);
  core.FS.registerDevice(device, {
    read: (_stream: unknown, heap: Int8Array, offset: number, length: number) =>
      read(new Uint8Array(heap.buffer, heap.byteOffset + offset, length)),
  });
  core.FS.mkdev(path, device);
}

/** Creates a virtual file at `path` that streams bytes written by ffmpeg into `write`. */
export function writeDevice(core: Core, path: string, write: (from: Uint8Array) => void): void {
  const device = nextDevice(core);
  core.FS.registerDevice(device, {
    write: (_stream: unknown, heap: Int8Array, offset: number, length: number) => {
      write(new Uint8Array(heap.buffer, heap.byteOffset + offset, length));
      return length;
    },
  });
  core.FS.mkdev(path, device);
}

/** Bytes on disk that ffmpeg can seek in, read and overwrite. */
export interface DiskFile {
  /** Reads into `into` from byte `at`, returning how many bytes there were. */
  read(into: Uint8Array, at: number): number;
  /** Writes `from` at byte `at`, returning how many bytes were written. */
  write(from: Uint8Array, at: number): number;
  size(): number;
}

// Emscripten's numbers for the errors a disk device reports.
const EIO = 29;
const EINVAL = 28;
const SEEK_CUR = 1;
const SEEK_END = 2;

/**
 * Creates a seekable virtual file at `path` whose bytes live in `file` instead of the core's memory, so ffmpeg can
 * write an MP4 larger than memory. A read or write that throws fails in ffmpeg as an I/O error, and `failed` gets
 * what was thrown.
 */
export function diskDevice(core: Core, path: string, file: DiskFile, failed: (error: unknown) => void): void {
  const device = nextDevice(core);
  const io = (run: () => number): number => {
    try {
      return run();
    } catch (error) {
      failed(error);
      throw new core.FS.ErrnoError(EIO);
    }
  };
  core.FS.registerDevice(device, {
    read: (_stream: unknown, heap: Int8Array, offset: number, length: number, position: number) =>
      io(() => file.read(new Uint8Array(heap.buffer, heap.byteOffset + offset, length), position)),
    write: (_stream: unknown, heap: Int8Array, offset: number, length: number, position: number) =>
      io(() => file.write(new Uint8Array(heap.buffer, heap.byteOffset + offset, length), position)),
    llseek: (stream: { position: number }, offset: number, whence: number) => {
      const from = whence === SEEK_CUR ? stream.position : whence === SEEK_END ? io(() => file.size()) : 0;
      if (from + offset < 0) throw new core.FS.ErrnoError(EINVAL);
      return from + offset;
    },
  });
  core.FS.mkdev(path, device);
}

/** Reads bytes of a file in the core's memory filesystem without copying when possible. */
export function fileBytes(core: Core, path: string): Uint8Array {
  const { node } = core.FS.lookupPath(path);
  if (node.contents instanceof Uint8Array && typeof node.usedBytes === 'number') {
    return node.contents.subarray(0, node.usedBytes);
  }
  return core.FS.readFile(path);
}
