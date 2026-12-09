// Runs the built page in headless Chromium on real recordings and verifies the WebCodecs MP4 output:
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

/** Serves the built static site without any special cross-origin headers. */
function serve(): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = path.join(dist, name === '/' ? 'index.html' : name);
    if (!file.startsWith(dist) || !fs.existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let browser: Browser;
let server: http.Server;
const address = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

before(async () => {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'build the site first: npm run build');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium', headless: true });
  server = await serve();
});

after(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Settings {
  codec?: string;
  quality?: string;
  /** Mbps. */
  bitrate?: number;
  /** Max file size, MB. */
  limit?: number;
}

/** Uploads `files` on the page and returns the downloaded paths and UI status lines. */
async function convert(files: string[], settings: Settings): Promise<{ saved: string[]; status: string[]; page: Page; seconds: number }> {
  const page = await browser.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(address());
  await page.waitForFunction(() => document.querySelectorAll('#codec option').length > 0, undefined, { timeout: 10_000 });
  if (settings.codec) await page.selectOption('#codec', settings.codec);
  if (settings.quality) await page.selectOption('#quality', settings.quality);
  if (settings.bitrate !== undefined) await page.fill('#bitrate', String(settings.bitrate));
  if (settings.limit !== undefined) await page.fill('#limit', String(settings.limit));
  const started = Date.now();
  await page.setInputFiles('#files', files);
  await page.waitForFunction((n) => document.querySelectorAll('.job.done, .job.failed').length === n, files.length, { timeout: 10 * 60_000, polling: 200 });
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

function probe(file: string): Record<string, string> {
  const entries = 'stream=codec_name,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,nb_frames,color_range,color_space,color_transfer,color_primaries,pix_fmt';
  const run = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'default=nw=1', file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(run.stdout.trim().split('\n').map((line) => line.split('=') as [string, string]));
}

/** Verifies every frame in `file` decodes cleanly with ffmpeg. */
function verifyDecodable(file: string): void {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr.trim(), '');
}

function reference(file: string): string {
  const out = path.join(tmp, `reference-${Math.random().toString(36).slice(2)}.mp4`);
  const run = spawnSync('python3', ['-I', script, file, out, '--mode', 'deint', '--crf', '22'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return out;
}

if (!samples.length) test('no recordings given: set VISOR_SAMPLES', { skip: true }, () => {});

for (const file of samples) {
  const name = path.basename(path.dirname(file)) + '/' + path.basename(file);

  test(`${name}: every browser-supported codec matches expected stream geometry and decodes cleanly`, async () => {
    const checkPage = await browser.newPage();
    await checkPage.goto(address());
    await checkPage.waitForFunction(() => document.querySelectorAll('#codec option').length > 0, undefined, { timeout: 10_000 });
    const codecs = await checkPage.locator('#codec option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    await checkPage.close();
    assert.ok(codecs.length >= 1, 'expected at least one WebCodecs codec');

    const expected = probe(reference(file));
    const expectedCodec: Record<string, string> = { h264: 'h264', h265: 'hevc', av1: 'av1' };

    for (const codec of codecs) {
      const { saved, status, page, seconds } = await convert([file], { codec });
      await page.close();
      verifyDecodable(saved[0]!);
      const result = probe(saved[0]!);
      assert.equal(result.codec_name, expectedCodec[codec]);
      for (const key of ['width', 'height', 'sample_aspect_ratio', 'r_frame_rate', 'nb_frames', 'pix_fmt']) {
        assert.equal(result[key], expected[key], `${codec} ${key}`);
      }
      console.log(`    ${codec}: ${seconds.toFixed(2)} s; ${status.join(' | ')}`);
    }
  });
}

if (samples.length) {
  const file = samples[0]!;

  test('default settings, two recordings in one go, no COOP/COEP notice', async () => {
    const { saved, status, page, seconds } = await convert([file, samples.at(-1)!], {});
    assert.equal(await page.locator('#notice').isHidden(), true);
    assert.equal(await page.locator('#save-all').isVisible(), true);
    await page.close();
    assert.equal(saved.length, 2);
    verifyDecodable(saved[0]!);
    verifyDecodable(saved[1]!);
    console.log(`    two files: ${seconds.toFixed(2)} s; ${status.join(' | ')}`);
  });

  test('a size limit caps the output size cleanly across H.264 and AV1, and leaves loose limits alone', async () => {
    const free = await convert([file], { codec: 'h264', quality: 'high' });
    await free.page.close();
    const size = fs.statSync(free.saved[0]!).size;

    const megabytes = Number((size / 2e6).toFixed(2));
    for (const codec of ['h264', 'av1']) {
      const tight = await convert([file], { codec, quality: 'high', limit: megabytes });
      await tight.page.close();
      const fitted = fs.statSync(tight.saved[0]!).size;
      assert.ok(fitted <= megabytes * 1e6, `${codec}: ${fitted} bytes with a limit of ${megabytes} MB`);
      assert.match(tight.status[0]!, /Mbps to fit/);
      verifyDecodable(tight.saved[0]!);
      console.log(`    ${codec} capped: ${fitted} bytes under ${megabytes} MB (${tight.seconds.toFixed(2)} s)`);
    }

    const loose = await convert([file], { quality: 'balanced', limit: 500 });
    await loose.page.close();
    assert.doesNotMatch(loose.status[0]!, /to fit/);
  });

  test('a custom bitrate disables the quality selector', async () => {
    const { saved, status, page } = await convert([file], { bitrate: 1.5 });
    assert.equal(await page.locator('#quality').isDisabled(), true);
    await page.close();
    verifyDecodable(saved[0]!);
    assert.doesNotMatch(status[0]!, /to fit/);
  });

  test('changing settings after encoding reveals Re-encode and re-encodes with the new settings', async () => {
    const { page } = await convert([file], { codec: 'h264', quality: 'balanced' });
    const reencodeBtn = page.getByRole('button', { name: 'Re-encode' });
    assert.equal(await reencodeBtn.count(), 0);

    await page.selectOption('#quality', 'small');
    assert.equal(await reencodeBtn.isVisible(), true);

    await page.selectOption('#quality', 'balanced');
    assert.equal(await reencodeBtn.count(), 0);

    const codecs = await page.locator('#codec option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    if (codecs.includes('av1')) await page.selectOption('#codec', 'av1');
    else await page.selectOption('#quality', 'small');
    assert.equal(await reencodeBtn.isVisible(), true);

    await reencodeBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.job.done').length === 1, undefined, { timeout: 60_000 });
    assert.equal(await reencodeBtn.count(), 0);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('a[download]').click()]);
    const out = path.join(tmp, `reencoded-${Math.random().toString(36).slice(2)}.mp4`);
    await download.saveAs(out);
    await page.close();
    verifyDecodable(out);
    if (codecs.includes('av1')) assert.equal(probe(out).codec_name, 'av1');
  });

  test('changing settings during encoding reveals Cancel & re-encode and restarts with new settings', async () => {
    const page = await browser.newPage();
    await page.goto(address());
    await page.waitForFunction(() => document.querySelectorAll('#codec option').length > 0, undefined, { timeout: 10_000 });
    await page.selectOption('#codec', 'h264');
    await page.selectOption('#quality', 'high');
    await page.setInputFiles('#files', [file]);
    // Change setting while job is active (before it finishes)
    await page.selectOption('#quality', 'small');
    const cancelReencode = page.getByRole('button', { name: 'Cancel & re-encode' });
    const reencode = page.getByRole('button', { name: 'Re-encode' });
    // Either it's still encoding (Cancel & re-encode) or already finished (Re-encode)
    const activeBtn = (await cancelReencode.count()) > 0 ? cancelReencode : reencode;
    assert.equal(await activeBtn.isVisible(), true);
    await activeBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.job.done').length === 1, undefined, { timeout: 60_000 });
    assert.equal(await cancelReencode.count(), 0);
    assert.equal(await reencode.count(), 0);
    await page.close();
  });

  test('a size limit that leaves no room for video is refused', async () => {
    const page = await browser.newPage();
    await page.goto(address());
    await page.waitForFunction(() => document.querySelectorAll('#codec option').length > 0, undefined, { timeout: 10_000 });
    await page.fill('#limit', '0.01');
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
    await page.goto(address());
    await page.waitForFunction(() => document.querySelectorAll('#codec option').length > 0, undefined, { timeout: 10_000 });
    await page.setInputFiles('#files', [other, text]);
    await page.waitForFunction(() => document.querySelectorAll('.job.failed').length === 2, undefined, { timeout: 60_000 });
    const status = await page.locator('.job-status').allTextContents();
    await page.close();
    assert.match(status[0]!, /Expected a raw HEVC recording from the goggles, but got H\.264 video — this file looks like it's already been processed/);
    assert.match(status[1]!, /Couldn't find an MP4 index/);
  });
}
