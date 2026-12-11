// Runs the built page in headless Chromium on real recordings and verifies the ffmpeg.wasm MP4 output:
//
//   npm run build && VISOR_SAMPLES=/path/a.MP4:/path/b.MP4 npm run test:browser
//
// Needs Chromium (CHROMIUM=/path/to/it when it is not /usr/bin/chromium), ffmpeg, ffprobe and python3.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser, chromium, type Page } from 'playwright-core';

const here = import.meta.dirname;
const dist = path.join(here, '..', 'dist');
const script = path.join(here, '..', 'python', 'dvr_deinterlace.py');
const samples = (process.env.VISOR_SAMPLES ?? '').split(':').filter(Boolean);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'visor-decoder-browser-'));
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const ISOLATION_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/** Serves the built static site, optionally with COOP/COEP headers for multi-threaded ffmpeg.wasm. */
function serve(isolated: boolean): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = path.join(dist, name === '/' ? 'index.html' : name);
    if (!file.startsWith(dist) || !fs.existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    const headers: Record<string, string> = {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      ...(isolated ? ISOLATION_HEADERS : {}),
    };
    response.writeHead(200, headers);
    fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let browser: Browser;
let isolatedServer: http.Server;
let plainServer: http.Server;
const address = (which: 'isolated' | 'plain' = 'isolated') => {
  const server = which === 'isolated' ? isolatedServer : plainServer;
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
};

before(async () => {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'build the site first: npm run build');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium', headless: true });
  [isolatedServer, plainServer] = await Promise.all([serve(true), serve(false)]);
});

after(async () => {
  await browser?.close();
  isolatedServer?.close();
  plainServer?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Settings {
  crf?: number;
  /** Mbps. */
  bitrate?: number;
  /** Max file size, MB. */
  limit?: number;
  server?: 'isolated' | 'plain';
}

/** Selects `value` in a dropdown, adding a temporary option when testing arbitrary values (e.g. tight size caps). */
async function chooseOption(page: Page, selector: string, value: string): Promise<void> {
  await page.locator(selector).evaluate((el, val) => {
    const select = el as HTMLSelectElement;
    if (!Array.from(select.options).some((opt) => opt.value === val)) {
      select.add(new Option(val, val));
    }
  }, value);
  await page.selectOption(selector, value);
}

/** Uploads `files` on the page and returns the downloaded paths and UI status lines. */
async function convert(files: string[], settings: Settings): Promise<{ saved: string[]; status: string[]; page: Page; seconds: number }> {
  const page = await browser.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(address(settings.server ?? 'isolated'));
  if (settings.crf !== undefined) await page.selectOption('#crf', String(settings.crf));
  if (settings.bitrate !== undefined) await page.selectOption('#bitrate', String(settings.bitrate));
  if (settings.limit !== undefined) await chooseOption(page, '#limit', String(settings.limit));
  const started = Date.now();
  await page.setInputFiles('#files', files);
  await page.waitForFunction((n) => document.querySelectorAll('.job.done, .job.failed').length === n, files.length, {
    timeout: 10 * 60_000,
    polling: 200,
  });
  const seconds = (Date.now() - started) / 1000;
  const status = await page.locator('.job-status').allTextContents();
  assert.equal(await page.locator('.job.failed').count(), 0, `${status.join(' | ')}\n${(await page.locator('.job pre').allTextContents()).join('\n')}`);
  assert.deepEqual(problems, []);
  const saved: string[] = [];
  for (const link of await page.locator('a[download]').all()) {
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    const to = path.join(tmp, `${saved.length}-${Math.random().toString(36).slice(2)}-${download.suggestedFilename()}`);
    await download.saveAs(to);
    saved.push(to);
  }
  return { saved, status, page, seconds };
}

function stream(file: string): string {
  const entries =
    'stream=codec_name,width,height,sample_aspect_ratio,display_aspect_ratio,r_frame_rate,avg_frame_rate,field_order,nb_frames,color_range,color_space,color_transfer,color_primaries,pix_fmt';
  const run = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'default=nw=1', file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function pictures(file: string): string {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

/** Verifies every frame in `file` decodes cleanly with ffmpeg. */
function verifyDecodable(file: string): void {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr.trim(), '');
}

/** The date in a file's header as ffprobe reads it, in seconds since 1970, or null when it holds none. */
function headerSeconds(file: string): number | null {
  const run = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=creation_time', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const text = run.stdout.trim();
  return text ? Date.parse(text) / 1000 : null;
}

/** A copy of `file` with no date in its header (as when the goggles' clock was not set), dated `seconds` as a file. */
function undatedCopy(file: string, seconds: number): string {
  const bytes = fs.readFileSync(file);
  for (const box of ['mvhd', 'tkhd', 'mdhd']) {
    const at = bytes.indexOf(box, 0, 'latin1');
    assert.ok(at > 0 && bytes[at + 4] === 0, `no ${box} of version 0 in ${file}`);
    bytes.fill(0, at + 8, at + 16);   // creation and modification, behind the version and flags
  }
  const to = path.join(tmp, `undated-${path.basename(file)}`);
  fs.writeFileSync(to, bytes);
  fs.utimesSync(to, seconds, seconds);
  return to;
}

/** Sizes of the files in the page's origin-private folder for converted videos. */
function outputFiles(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('visor-dvr-decoder', { create: true });
    const sizes: number[] = [];
    for await (const handle of dir.values()) {
      if (handle.kind !== 'file') continue;
      // A file the page is deleting can vanish between being listed and being read.
      const file = await (handle as FileSystemFileHandle).getFile().catch(() => null);
      if (file) sizes.push(file.size);
    }
    return sizes;
  });
}

/** Waits until the page's folder for converted videos holds `count` files (a stopped worker's closes a moment later). */
async function outputsLeft(page: Page, count: number): Promise<void> {
  for (let tries = 0; (await outputFiles(page)).length !== count; tries++) {
    assert.ok(tries < 50, `files left: ${await outputFiles(page)}`);
    await new Promise((wait) => setTimeout(wait, 100));
  }
}

function referenceLossless(file: string): string {
  const out = path.join(tmp, `reference-${Math.random().toString(36).slice(2)}.mp4`);
  const run = spawnSync('python3', ['-I', script, file, out, '--mode', 'deint', '--crf', '0'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return out;
}

if (!samples.length) test('no recordings given: set VISOR_SAMPLES', { skip: true }, () => {});

for (const file of samples) {
  const name = path.basename(path.dirname(file)) + '/' + path.basename(file);

  test(`${name}: lossless browser output matches the Python reference frame for frame`, async () => {
    const theirs = referenceLossless(file);
    const { saved, status, page, seconds } = await convert([file], { crf: 0 });
    await page.close();
    assert.equal(stream(saved[0]!), stream(theirs));
    assert.equal(pictures(saved[0]!), pictures(theirs));
    console.log(`    lossless: ${seconds.toFixed(2)} s; ${status.join(' | ')}`);
  });
}

if (samples.length) {
  const file = samples[0]!;

  test('default settings, two recordings in one go, multi-threaded with no notice', async () => {
    const { saved, status, page, seconds } = await convert([file, samples.at(-1)!], {});
    assert.equal(await page.locator('#notice').isHidden(), true);
    assert.equal(await page.locator('#save-all').isVisible(), true);
    await page.close();
    assert.equal(saved.length, 2);
    verifyDecodable(saved[0]!);
    verifyDecodable(saved[1]!);
    console.log(`    two files: ${seconds.toFixed(2)} s; ${status.join(' | ')}`);
  });

  test("the output is dated like the recording: its header's date, or the file's where the header holds none", async () => {
    const fileDate = Date.UTC(2026, 5, 1, 12, 30, 15) / 1000;
    const undated = undatedCopy(file, fileDate);
    assert.equal(headerSeconds(undated), null);
    const { saved, page } = await convert([file, undated], { crf: 28 });
    await page.close();
    assert.equal(headerSeconds(saved[0]!), headerSeconds(file) ?? Math.floor(fs.statSync(file).mtimeMs / 1000));
    assert.equal(headerSeconds(saved[1]!), fileDate);
  });

  test('single-threaded fallback works when served without COOP/COEP headers', async () => {
    const { saved, status, page, seconds } = await convert([file], { server: 'plain' });
    assert.equal(await page.locator('#notice').isVisible(), true);
    await page.close();
    verifyDecodable(saved[0]!);
    console.log(`    single-threaded: ${seconds.toFixed(2)} s; ${status.join(' | ')}`);
  });

  test('a size limit caps the output cleanly via 2-pass x264, and leaves loose limits alone', async () => {
    const free = await convert([file], { crf: 16 });
    await free.page.close();
    const size = fs.statSync(free.saved[0]!).size;

    const megabytes = Number((size / 2e6).toFixed(2));
    const tight = await convert([file], { crf: 16, limit: megabytes });
    await tight.page.close();
    const fitted = fs.statSync(tight.saved[0]!).size;
    assert.ok(fitted <= megabytes * 1e6, `${fitted} bytes with a limit of ${megabytes} MB`);
    assert.match(tight.status[0]!, /Mbps to fit/);
    verifyDecodable(tight.saved[0]!);
    console.log(`    capped: ${fitted} bytes under ${megabytes} MB (${tight.seconds.toFixed(2)} s)`);

    const loose = await convert([file], { crf: 16, limit: 500 });
    await loose.page.close();
    assert.doesNotMatch(loose.status[0]!, /to fit/);
  });

  test('the video is written to a file in browser storage, which Remove deletes and a later visit sweeps up', async () => {
    const { saved, page } = await convert([file], { crf: 28 });
    assert.deepEqual(await outputFiles(page), [fs.statSync(saved[0]!).size]);
    await page.getByRole('button', { name: 'Remove' }).click();
    await outputsLeft(page, 0);

    // A file no open tab has claimed, as a tab closed mid-conversion leaves behind.
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('visor-dvr-decoder', { create: true });
      await dir.getFileHandle('left-over.mp4', { create: true });
    });
    assert.deepEqual(await outputFiles(page), [0]);
    await page.reload();
    await outputsLeft(page, 0);
    await page.close();
  });

  test('a custom bitrate disables the Quality dropdown', async () => {
    const { saved, status, page } = await convert([file], { bitrate: 2 });
    assert.equal(await page.locator('#crf').isDisabled(), true);
    await page.close();
    verifyDecodable(saved[0]!);
    assert.doesNotMatch(status[0]!, /to fit/);
  });

  test('changing settings after encoding reveals Re-encode and re-encodes with the new settings', async () => {
    const { saved: first, page } = await convert([file], { crf: 16 });
    const reencodeBtn = page.getByRole('button', { name: 'Re-encode' });
    assert.equal(await reencodeBtn.count(), 0);

    await page.selectOption('#crf', '28');
    assert.equal(await reencodeBtn.isVisible(), true);

    await page.selectOption('#crf', '16');
    assert.equal(await reencodeBtn.count(), 0);

    await page.selectOption('#crf', '28');
    assert.equal(await reencodeBtn.isVisible(), true);

    await reencodeBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.job.done').length === 1, undefined, { timeout: 60_000 });
    assert.equal(await reencodeBtn.count(), 0);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('a[download]').click()]);
    const out = path.join(tmp, `reencoded-${Math.random().toString(36).slice(2)}.mp4`);
    await download.saveAs(out);
    await page.close();
    verifyDecodable(out);
    assert.ok(fs.statSync(out).size < fs.statSync(first[0]!).size, 'Small (CRF 28) should be smaller than High (CRF 16)');
  });

  test('changing settings during encoding reveals Cancel & re-encode and restarts with new settings', async () => {
    const page = await browser.newPage();
    await page.goto(address('isolated'));
    await page.selectOption('#crf', '16');
    await page.setInputFiles('#files', [file]);
    await page.selectOption('#crf', '28');
    const cancelReencode = page.getByRole('button', { name: 'Cancel & re-encode' });
    const reencode = page.getByRole('button', { name: 'Re-encode' });
    const activeBtn = (await cancelReencode.count()) > 0 ? cancelReencode : reencode;
    assert.equal(await activeBtn.isVisible(), true);
    await activeBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.job.done').length === 1, undefined, { timeout: 60_000 });
    assert.equal(await cancelReencode.count(), 0);
    assert.equal(await reencode.count(), 0);
    await outputsLeft(page, 1);
    await page.close();
  });

  test('a size limit that leaves no room for video is refused', async () => {
    const page = await browser.newPage();
    await page.goto(address('isolated'));
    await chooseOption(page, '#limit', '0.01');
    await page.setInputFiles('#files', [file]);
    await page.waitForFunction(() => document.querySelectorAll('.job.failed').length === 1, undefined, { timeout: 60_000 });
    const status = await page.locator('.job-status').allTextContents();
    await page.close();
    assert.match(status[0]!, /0\.01 MB is too small for a \d+:\d\d recording/);
  });

  test('a file that is not a recording is refused with a reason', async () => {
    const other = path.join(tmp, 'processed.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', other]);
    assert.equal(made.status, 0);
    const text = path.join(tmp, 'notes.mp4');
    fs.writeFileSync(text, 'not a video at all, just some text that is long enough to read a header from');
    const page = await browser.newPage();
    await page.goto(address('isolated'));
    await page.setInputFiles('#files', [other, text]);
    await page.waitForFunction(() => document.querySelectorAll('.job.failed').length === 2, undefined, { timeout: 60_000 });
    const status = await page.locator('.job-status').allTextContents();
    await page.close();
    assert.match(status[0]!, /Expected a raw HEVC recording from the goggles, but got H\.264 video — this file looks like it's already been processed/);
    assert.match(status[1]!, /Couldn't find an MP4 index/);
  });
}
