// Compares this tool with the reference script, python/dvr_deinterlace.py, on real recordings:
//
//   VISOR_SAMPLES=/path/a.MP4:/path/b.MP4 npm run test:native
//
// For every recording: the same report on its marks, the same frames handed to the encoder byte for byte
// (as a checksum), and the same frame rate, field order, pixel shape and colour tags on the encoder's command
// line. For the first recording also the finished files of both, encoded without loss and compared picture by
// picture. Needs ffmpeg, ffprobe and python3.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, type EncodeSettings } from '../src/core/args.ts';
import { guessNote, prepare } from '../src/core/convert.ts';
import type { Mode } from '../src/core/frames.ts';
import { knownDate } from '../src/core/mp4.ts';
import { openRecording } from '../src/core/recording.ts';
import { WindowedSource } from '../src/core/source.ts';
import { FileSource, nativeDecoder } from './node-io.ts';

const here = import.meta.dirname;
const script = path.join(here, '..', 'python', 'dvr_deinterlace.py');
const samples = (process.env.VISOR_SAMPLES ?? '').split(':').filter(Boolean);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'visor-decoder-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

function which(name: string): string {
  return spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
}

// A directory holding only the stand-in, in front of the real ffmpeg on the PATH.
const shimDir = path.join(tmp, 'bin');
fs.mkdirSync(shimDir);
fs.copyFileSync(path.join(here, 'capture-ffmpeg.sh'), path.join(shimDir, 'ffmpeg'));
fs.chmodSync(path.join(shimDir, 'ffmpeg'), 0o755);
const realFfmpeg = which('ffmpeg');

function python(args: string[], capture?: string): { stderr: string; status: number | null } {
  const env = capture
    ? { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, VISOR_CAPTURE: capture, VISOR_FFMPEG: realFfmpeg }
    : process.env;
  const run = spawnSync('python3', ['-I', script, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 26 });
  return { stderr: run.stderr, status: run.status };
}

const COLOUR_NAMES: Record<string, Record<number, string>> = {
  '-colorspace': { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m' },
  '-color_primaries': { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m' },
  '-color_trc': { 1: 'bt709', 4: 'gamma22', 5: 'gamma28', 6: 'smpte170m' },
  '-color_range': { 1: 'tv', 2: 'pc' },
};

/** The value behind `flag` on a command line, taken from the output's side (the last one). */
function option(args: string[], flag: string): string | undefined {
  const at = args.lastIndexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

/** What of a command line has to agree between the two tools. */
function essentials(args: string[], numbersToNames: boolean): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {
    size: option(args, '-s'),
    framerate: option(args, '-framerate'),
    filters: option(args, '-vf'),
    flags: option(args, '-flags'),
    order: /(tff|bff)=1/.exec(option(args, '-x264-params') ?? '')?.[0],
  };
  for (const flag of Object.keys(COLOUR_NAMES)) {
    const value = option(args, flag);
    out[flag] = value !== undefined && numbersToNames ? COLOUR_NAMES[flag]![Number(value)] ?? value : value;
    // On the input's side as well, so that neither ffmpeg converts the pixels.
    out[`${flag} on the input`] = String(args.indexOf(flag) >= 0 && args.indexOf(flag) < args.indexOf('-i'));
  }
  return out;
}

/** Interleaves the two chroma planes, as the reference script's frames have them. */
function nv12(frame: Uint8Array, luma: number, out: Uint8Array): void {
  out.set(frame.subarray(0, luma));
  const quarter = luma >> 2;
  for (let i = 0; i < quarter; i++) {
    out[luma + 2 * i] = frame[luma + i]!;
    out[luma + 2 * i + 1] = frame[luma + quarter + i]!;
  }
}

function open(file: string, settings: EncodeSettings) {
  const source = new FileSource(file);
  const windowed = new WindowedSource(source);
  const recording = openRecording(windowed);
  recording.created ??= knownDate(Math.floor(fs.statSync(file).mtimeMs));   // as the page does with the dropped file
  return { source, recording, conversion: prepare(recording, settings, nativeDecoder(recording, windowed)) };
}

/** The date in a file's header as ffprobe reads it, in seconds since 1970, or null when it holds none. */
function headerSeconds(file: string): number | null {
  const run = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags=creation_time', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const text = run.stdout.trim();
  return text ? Date.parse(text) / 1000 : null;
}

if (!samples.length) test('no recordings given: set VISOR_SAMPLES', { skip: true }, () => {});

for (const file of samples) {
  const name = path.basename(path.dirname(file)) + '/' + path.basename(file);

  test(`${name}: the report on its marks`, () => {
    const reference = python([file, '--marks']);
    assert.equal(reference.status, 0, reference.stderr);
    const { source, conversion } = open(file, DEFAULT_SETTINGS);
    source.close();
    const mine = (conversion.guess ? guessNote(conversion.guess) + '\n' : '') + conversion.summary + '\n';
    assert.equal(mine, reference.stderr);
  });

  test(`${name}: the date in its header`, () => {
    const source = new FileSource(file);
    const { created } = openRecording(new WindowedSource(source));
    source.close();
    const theirs = headerSeconds(file);
    assert.equal(created, theirs === null ? null : theirs * 1000);
  });

  for (const mode of ['interlaced', 'weave', 'deint'] as Mode[]) {
    test(`${name}: ${mode}, the frames and the command line for the encoder`, () => {
      const capture = path.join(tmp, `capture-${Math.random().toString(36).slice(2)}`);
      const reference = python([file, path.join(tmp, 'unused.mp4'), '--mode', mode], capture);
      assert.equal(reference.status, 0, reference.stderr);
      const referenceArgs = fs.readFileSync(`${capture}.args`, 'utf8').trimEnd().split('\n');

      const settings: EncodeSettings = { ...DEFAULT_SETTINGS, mode };
      const { source, conversion } = open(file, settings);
      assert.deepEqual(essentials(conversion.args('-', 'out.mp4'), true), essentials(referenceArgs, false));

      // deint hands the encoder the same frames as interlaced; one checksum of them is enough.
      if (mode !== 'deint') {
        const { fields } = conversion;
        const frames = conversion.frames();
        const frame = new Uint8Array(fields.frameSize);
        const interleaved = new Uint8Array(fields.frameSize);
        const hash = createHash('md5');
        let count = 0;
        while (frames.next(frame)) {
          nv12(frame, 2 * fields.w * fields.h, interleaved);
          hash.update(interleaved);
          count++;
        }
        assert.equal(count, frames.frames);
        assert.equal(count * fields.frameSize, Number(fs.readFileSync(`${capture}.bytes`, 'utf8')));
        assert.equal(hash.digest('hex'), fs.readFileSync(`${capture}.md5`, 'utf8').trim());
      }
      source.close();
    });
  }
}

/** Runs the installed ffmpeg with this tool's command line, feeding it the frames. */
async function encodeNatively(file: string, settings: EncodeSettings, output: string): Promise<void> {
  const { source, conversion } = open(file, settings);
  const ffmpeg = spawn('ffmpeg', ['-y', '-v', 'error', ...conversion.args('-', output)], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise<number | null>((resolve) => ffmpeg.on('close', resolve));
  const frame = new Uint8Array(conversion.fields.frameSize);
  const frames = conversion.frames();
  while (frames.next(frame)) {
    if (!ffmpeg.stdin.write(frame.slice())) await new Promise((resolve) => ffmpeg.stdin.once('drain', resolve));
  }
  ffmpeg.stdin.end();
  assert.equal(await done, 0);
  source.close();
}

function pictures(file: string): string {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function stream(file: string): string {
  const entries = 'stream=codec_name,width,height,sample_aspect_ratio,display_aspect_ratio,r_frame_rate,avg_frame_rate,field_order,nb_frames,color_range,color_space,color_transfer,color_primaries,pix_fmt';
  return spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'default=nw=1', file], { encoding: 'utf8' }).stdout;
}

if (samples.length) {
  const file = samples[0]!;
  for (const mode of ['deint', 'interlaced', 'weave'] as Mode[]) {
    test(`${path.basename(file)}: ${mode}, the finished file against the reference script's, without loss`, async () => {
      const theirs = path.join(tmp, `theirs-${mode}.mp4`);
      const mine = path.join(tmp, `mine-${mode}.mp4`);
      const reference = python([file, theirs, '--mode', mode, '--crf', '0']);
      assert.equal(reference.status, 0, reference.stderr);
      await encodeNatively(file, { mode, crf: 0, bitrate: null, preset: 'ultrafast', threads: 4 }, mine);
      assert.equal(stream(mine), stream(theirs));
      assert.equal(pictures(mine), pictures(theirs));
      // Both are dated like the recording, the reference script's also as a file.
      const made = headerSeconds(file) ?? Math.floor(fs.statSync(file).mtimeMs / 1000);
      assert.deepEqual([headerSeconds(mine), headerSeconds(theirs)], [made, made]);
      assert.equal(Math.floor(fs.statSync(theirs).mtimeMs / 1000), made);
    });
  }
}
