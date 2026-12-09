// Checks that need nothing but Node: the same cases as the reference script's --selftest, and a few of this tool's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, encodeArgs, outputName } from '../src/core/args.ts';
import { presetBitrate } from '../src/core/codecs.ts';
import { Fields } from '../src/core/fields.ts';
import { containerBytes, fitBitrate, lowerBitrate } from '../src/core/fit.ts';
import { FrameSource } from '../src/core/frames.ts';
import { annexB, parseHvcC } from '../src/core/hevc.ts';
import { BLACK, FIELD, type Kind, type Lines, LOWER, type Mark, MarkReader, NOLINES, parseMark, REPEAT, UPPER } from '../src/core/marks.ts';
import { readVideoTrack } from '../src/core/mp4.ts';
import { muxMp4 } from '../src/core/mux.ts';
import { type Plan, planSlots, type Slot, spansOf } from '../src/core/plan.ts';
import type { Recording } from '../src/core/recording.ts';
import type { ByteSource } from '../src/core/source.ts';

const f = (field: number, lines: Lines, epoch = 1): Mark => ({ lines, kind: FIELD, field, epoch });
const m = (lines: Lines, kind: Kind, field: number, epoch: number): Mark => ({ lines, kind, field, epoch });
const ones = (n: number) => new Array<number>(n).fill(1);
const alternating = (slots: Slot[]) => slots.every((s, i) => i === 0 || s.parity !== slots[i - 1]!.parity);
const makes = (slots: Slot[]) => slots.map((s) => s.make);

const UUID = [0xa8, 0x96, 0xe9, 0x84, 0xe1, 0xf1, 0xd6, 0xe5, 0x9b, 0x9c, 0x78, 0xc1, 0xa7, 0x6d, 0x69, 0xaf];
const markNal = (text: string) => Uint8Array.from([0x4e, 0x01, 5, 35, ...UUID, ...Buffer.from(text, 'latin1'), 0x80]);
const withLength = (...nals: Uint8Array[]) =>
  Uint8Array.from(nals.flatMap((n) => [0, 0, n.length >> 8, n.length & 255, ...n]));

test('clean recordings keep every picture, starting with either parity', () => {
  for (const start of [UPPER, LOWER] as const) {
    const marks = Array.from({ length: 9 }, (_, k) => f(100 + k, ((start + k) % 2) as Lines));
    const plan = planSlots(marks, ones(9));
    assert.equal(plan.order, start);
    assert.ok(alternating(plan.slots));
    assert.deepEqual([plan.counts['as-is'], plan.counts.shift, plan.counts.insert], [9, 0, 0]);
  }
});

test('a repeat over one missing field is moved half a line', () => {
  const plan = planSlots([f(1, 0), f(2, 1), m(1, REPEAT, 2, 1), f(4, 1), f(5, 0)], ones(5));
  assert.ok(alternating(plan.slots));
  assert.deepEqual(makes(plan.slots), ['as-is', 'as-is', 'shift', 'as-is', 'as-is']);
});

test('of two repeats over two missing fields one fits as it is', () => {
  const plan = planSlots([f(1, 0), f(2, 1), m(1, REPEAT, 2, 1), m(1, REPEAT, 2, 1), f(5, 0)], ones(5));
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.counts.shift, plan.counts['as-is'], plan.counts.insert], [1, 4, 0]);
});

test('a cut of an odd number of fields gets one period put in', () => {
  const plan = planSlots([f(1, 0), f(2, 1), f(6, 1), f(7, 0)], ones(4));
  assert.ok(alternating(plan.slots));
  assert.equal(plan.slots.length, 5);
  assert.equal(plan.counts.insert, 1);
  assert.deepEqual(plan.slots[2], { picture: 2, parity: UPPER, make: 'insert' });
  assert.deepEqual(plan.slots[3], { picture: 2, parity: LOWER, make: 'as-is' });
});

test('a cut of an even number of fields needs nothing', () => {
  const plan = planSlots([f(1, 0), f(2, 1), f(5, 0), f(6, 1)], ones(4));
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.slots.length, plan.counts.insert, plan.counts.shift], [4, 0, 0]);
});

test('a decoder restart with the same parity again gets one period put in', () => {
  const plan = planSlots([f(1, 0), f(2, 1, 1), f(0, 1, 2), f(1, 0, 2)], ones(4));
  assert.ok(alternating(plan.slots));
  assert.equal(plan.counts.insert, 1);
});

test('field numbers the decoder calls unknown count as a cut', () => {
  const plan = planSlots([f(1, 0), f(2, 1), f(0x80000003, 1), f(0x80000004, 1)], ones(4));
  assert.ok(alternating(plan.slots));
  assert.equal(plan.counts.insert, 2);
});

test('the field number wraps without counting as a cut', () => {
  const plan = planSlots([f(0x7ffffffe, 0), f(0x7fffffff, 1)], ones(2));
  assert.equal(plan.counts.insert + plan.counts.shift, 0);
});

test('black pictures and a picture without a mark take the parity of their period', () => {
  const plan = planSlots([f(1, 1), m(NOLINES, BLACK, 2, 1), m(NOLINES, BLACK, 2, 1), null, f(5, 1)], ones(5));
  assert.equal(plan.order, LOWER);
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.counts.black, plan.counts.unmarked, plan.slots.length], [2, 1, 5]);
});

test('a held sample lasting three periods has its middle one moved', () => {
  const plan = planSlots([f(1, 0), f(2, 1), f(5, 0)], [1, 3, 1]);
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.slots.length, plan.counts.held, plan.counts.shift], [5, 2, 1]);
});

test('without any mark the fields alternate from the guess', () => {
  const plan = planSlots(new Array<null>(6).fill(null), ones(6), LOWER);
  assert.equal(plan.order, LOWER);
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.counts.shift, plan.counts.unmarked], [0, 6]);
});

test("the mark's bytes, as the recorder writes them", () => {
  const nal = markNal('11r0001a3f100000002');
  assert.deepEqual(parseMark(nal), { lines: LOWER, kind: REPEAT, field: 0x1a3f1, epoch: 2 });
  assert.deepEqual(parseMark(markNal('1xbffffffff00000000')), { lines: NOLINES, kind: BLACK, field: 0xffffffff, epoch: 0 });
  assert.equal(parseMark(markNal('21r0001a3f100000002')), null);               // another layout version
  assert.equal(parseMark(markNal('11r0001a3g100000002')), null);               // not a number
  const other = nal.slice();
  other[5] = 0;
  assert.equal(parseMark(other), null);                                         // another identifier
  assert.equal(parseMark(nal.subarray(0, 38)), null);
});

test('a mark belongs to the next picture that starts', () => {
  const reader = new MarkReader(4);
  const idr = Uint8Array.from([0x26, 0x01, 0xaf, 0x10]);
  const first = Uint8Array.from([0x02, 0x01, 0xd0, 0x11]);
  const more = Uint8Array.from([0x02, 0x01, 0x50, 0x11]);
  assert.ok(reader.sample(withLength(markNal('11r0001a3f100000002'), idr)));
  assert.ok(reader.sample(withLength(first, more)));
  assert.equal(reader.marks.length, 2);
  assert.equal(reader.marks[0]!.field, 0x1a3f1);
  assert.equal(reader.marks[1], null);
  assert.equal(new MarkReader(4).sample(Uint8Array.from([0, 0, 0, 9, 1, 2])), false);   // a length past the end
});

test('moving a picture half a line, and weaving', () => {
  const fields = new Fields(4, 4);
  const rows = (...values: number[]) => values.flatMap((v) => [v, v, v, v]);
  const half = (...values: number[]) => values.flatMap((v) => [v, v]);
  const picture = Uint8Array.from([...rows(10, 20, 30, 40), ...half(100, 120), ...half(60, 80)]);
  const down = new Uint8Array(fields.size);
  const up = new Uint8Array(fields.size);
  fields.shift(picture, LOWER, down);
  fields.shift(picture, UPPER, up);
  assert.deepEqual([...down], [...rows(15, 25, 35, 40), ...half(110, 120), ...half(70, 80)]);
  assert.deepEqual([...up], [...rows(10, 15, 25, 35), ...half(100, 110), ...half(60, 70)]);
  const frame = new Uint8Array(fields.frameSize);
  fields.weave(picture, down, frame);
  assert.deepEqual([...frame], [...rows(10, 15, 20, 25, 30, 35, 40, 40), ...half(100, 110, 120, 120), ...half(60, 70, 80, 80)]);
  assert.deepEqual([...fields.black], [...rows(16, 16, 16, 16), ...half(128, 128), ...half(128, 128)]);
});

test('frames: pairs of periods, an odd one at the end paired with itself', () => {
  const fields = new Fields(2, 2);
  const picture = (v: number) => Uint8Array.from([v, v, v + 1, v + 1, v + 2, v + 3]);
  const store = { picture: (i: number) => picture(10 * (i + 1)) };
  const plan = planSlots([f(1, 1), f(2, 0), f(3, 1)], ones(3));
  const frames = new FrameSource(fields, plan, 'interlaced', store);
  assert.equal(frames.frames, 2);
  const out = new Uint8Array(fields.frameSize);
  assert.ok(frames.next(out));                     // picture 0 holds the lower lines, picture 1 the upper ones
  assert.deepEqual([...out], [20, 20, 10, 10, 21, 21, 11, 11, 22, 12, 23, 13]);
  assert.ok(frames.next(out));                     // picture 2 on the lower lines, itself moved up on the upper ones
  assert.deepEqual([...out], [30, 30, 30, 30, 31, 31, 31, 31, 32, 32, 33, 33]);
  assert.equal(frames.next(out), false);

  const each = new FrameSource(fields, plan, 'weave', store);
  assert.equal(each.frames, 3);
  assert.ok(each.next(out));                       // the first period has no field before it
  assert.deepEqual([...out], [10, 10, 10, 10, 11, 11, 11, 11, 12, 12, 13, 13]);
  assert.ok(each.next(out));
  assert.deepEqual([...out], [20, 20, 10, 10, 21, 21, 11, 11, 22, 12, 23, 13]);
  assert.ok(each.next(out));
  assert.deepEqual([...out], [20, 20, 30, 30, 21, 21, 31, 31, 22, 32, 23, 33]);
  assert.equal(each.next(out), false);
});

test('field periods from sample durations', () => {
  assert.deepEqual(spansOf([1001, 1001, 3003, 1001, 77]), { spans: [1, 1, 3, 1, 1], tick: 1001 });
  assert.deepEqual(spansOf([20020, 20019, 20020, 0]), { spans: [1, 1, 1, 1], tick: 20019 });
  assert.deepEqual(spansOf([5]), { spans: [1], tick: 1 });
});

test('parameter sets and samples become a stream with start codes', () => {
  const hvcC = new Uint8Array(23 + 3 + 2 + 3 + 3 + 2 + 2);
  hvcC[21] = 0xff;                                  // four bytes of length
  hvcC[22] = 2;
  hvcC.set([0x20, 0, 1, 0, 3, 0x40, 1, 9], 23);     // one VPS of three bytes
  hvcC.set([0x21, 0, 1, 0, 2, 0x42, 1], 31);        // one SPS of two bytes
  const config = parseHvcC(hvcC);
  assert.equal(config.lengthSize, 4);
  assert.deepEqual([...config.sps!], [0x42, 1]);
  const stream = annexB(config, [withLength(Uint8Array.from([0x26, 1, 0x80]), Uint8Array.from([7]))]);
  assert.deepEqual([...stream], [0, 0, 0, 1, 0x40, 1, 9, 0, 0, 0, 1, 0x42, 1, 0, 0, 0, 1, 0x26, 1, 0x80, 0, 0, 0, 1, 7]);
});

test('output names', () => {
  assert.equal(outputName('VISR_0007_UNPROCESSED.mp4'), 'VISR_0007.mp4');
  assert.equal(outputName('visr_0007_unprocessed.MP4'), 'visr_0007.mp4');
  assert.equal(outputName('ANALOG_0049.MP4'), 'ANALOG_0049_PROCESSED.mp4');
  assert.equal(outputName('clip'), 'clip_PROCESSED.mp4');
});

test('the bitrate that fills a size limit', () => {
  // 10 MB for three minutes of 60 fps: 444 kbit/s would fill it to the byte with zero container overhead.
  // With 15% single-pass headroom we intentionally undershoot so pass 1 rarely needs a retry.
  const kbps = fitBitrate(10e6, 10800, 180)!;
  assert.ok(kbps > 350 && kbps < 400, String(kbps));
  assert.ok(((kbps * 1000) / 8) * 180 + containerBytes(10800) < 10e6);
  assert.equal(fitBitrate(10e3, 548, 9), null);
  assert.equal(fitBitrate(10e6, 0, 0), null);
  // After an overshoot, the retry cuts proportionally plus an extra 12% safety margin.
  assert.ok(lowerBitrate(1000, 10.5e6, 10e6) < (1000 * 10) / 10.5);
  assert.equal(lowerBitrate(1000, 10_000_001, 10e6), 879);
  assert.equal(lowerBitrate(2, 10.01e6, 10e6), 1);
});

test('the encoder is told a quality, a bitrate, or one of the two runs for a size limit', () => {
  const recording = {
    width: 640, height: 240, track: { timescale: 60000 }, tick: 1001, sar: [1, 2],
    colour: { matrix: 6, primaries: null, transfer: null, range: 1 },
  } as unknown as Recording;
  const plan = { order: UPPER, slots: [] } as unknown as Plan;
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  const quality = encodeArgs(recording, plan, DEFAULT_SETTINGS, '/in', '/out.mp4');
  assert.equal(after(quality, '-crf'), '16');
  assert.ok(!quality.includes('-b:v') && !quality.includes('-pass'));
  assert.deepEqual(quality.slice(-3), ['-movflags', '+faststart', '/out.mp4']);

  const rate = encodeArgs(recording, plan, { ...DEFAULT_SETTINGS, bitrate: 2500 }, '/in', '/out.mp4');
  assert.equal(after(rate, '-b:v'), '2500k');
  assert.ok(!rate.includes('-crf') && !rate.includes('-pass'));

  // The measuring run keeps the quality (or the bitrate) and writes a bare stream; the second gets its own bitrate.
  const first = encodeArgs(recording, plan, DEFAULT_SETTINGS, '/in', '/size', { run: 1, log: '/pass' });
  assert.equal(after(first, '-crf'), '16');
  assert.deepEqual([after(first, '-pass'), after(first, '-passlogfile')], ['1', '/pass']);
  assert.deepEqual(first.slice(-3), ['-f', 'h264', '/size']);
  const second = encodeArgs(recording, plan, { ...DEFAULT_SETTINGS, bitrate: 2500 }, '/in', '/out.mp4', { run: 2, log: '/pass', bitrate: 410 });
  assert.equal(after(second, '-b:v'), '410k');
  assert.deepEqual([after(second, '-pass'), after(second, '-passlogfile')], ['2', '/pass']);
  assert.ok(!second.includes('-crf'));
  assert.deepEqual(second.slice(-3), ['-movflags', '+faststart', '/out.mp4']);
  // Apart from rate-control and pass flags, all runs encode the same stream.
  const rateFlags = new Set(['-crf', '-b:v', '-pass', '-passlogfile']);
  const common = (args: string[]) =>
    args
      .filter((arg, i) => !rateFlags.has(arg) && !rateFlags.has(args[i - 1] ?? ''))
      .slice(0, -3);
  assert.deepEqual(common(first), common(quality));
  assert.deepEqual(common(second), common(quality));
});

function bytesSource(buf: Uint8Array): ByteSource {
  return { size: buf.length, read: (offset, length) => buf.subarray(offset, offset + length) };
}

test('MP4 muxer writes valid faststart files for H.264, H.265, and AV1', async () => {
  const colour = { matrix: 6, primaries: 6, transfer: 6, range: 1 };
  const samples = [
    { data: Uint8Array.from([0, 0, 0, 2, 0x65, 0x88]), key: true, pts: 0, duration: 1001 },
    { data: Uint8Array.from([0, 0, 0, 2, 0x41, 0x99]), key: false, pts: 1001, duration: 1001 },
    { data: Uint8Array.from([0, 0, 0, 2, 0x41, 0xaa]), key: false, pts: 2002, duration: 1001 },
  ];

  // H.264 with avcC
  const h264Blob = muxMp4(
    { codec: 'h264', codecString: 'avc1.64001f', width: 640, height: 480, timescale: 60000, sar: [2, 2], colour, description: Uint8Array.from([1, 0x64, 0, 0x1f, 0xff]) },
    samples,
  );
  const h264Bytes = new Uint8Array(await h264Blob.arrayBuffer());
  const h264Text = Buffer.from(h264Bytes).toString('latin1');
  assert.ok(h264Text.indexOf('moov') < h264Text.indexOf('mdat'), 'faststart: moov before mdat');
  const h264Track = readVideoTrack(bytesSource(h264Bytes));
  assert.equal(h264Track.codec, 'avc1');
  assert.equal(h264Track.width, 640);
  assert.equal(h264Track.height, 480);
  assert.equal(h264Track.timescale, 60000);
  assert.equal(h264Track.sampleCount, 3);
  assert.deepEqual(h264Track.pasp, [1, 1]);
  assert.deepEqual([...h264Track.sync], [1, 0, 0]);
  assert.equal(h264Track.reordered, false);
  assert.deepEqual([...h264Bytes.subarray(h264Track.offsets[0]!, h264Track.offsets[0]! + h264Track.sizes[0]!)], [...samples[0]!.data]);

  // H.265 with hvcC and PAL SAR (12:11 -> reduced)
  const hvcC = Uint8Array.from([1, 1, 0x60, 0, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 93, 0xf0, 0, 0xfc, 0xfd, 0xf8, 0xf8, 0, 0, 0x0f, 0]);
  const h265Blob = muxMp4(
    { codec: 'h265', codecString: 'hvc1.1.6.L93.B0', width: 640, height: 576, timescale: 50, sar: [12, 10], colour, description: hvcC },
    samples.map((s, i) => ({ ...s, pts: i, duration: 1 })),
  );
  const h265Track = readVideoTrack(bytesSource(new Uint8Array(await h265Blob.arrayBuffer())));
  assert.equal(h265Track.codec, 'hvc1');
  assert.deepEqual(h265Track.pasp, [6, 5]);
  assert.deepEqual([...h265Track.hvcC!], [...hvcC]);

  // AV1 with synthesized av1C (description = null) and Sequence Header OBU in first keyframe
  const tdObu = [0x12, 0x00]; // temporal delimiter (type=2, has_size=1, size=0)
  const seqObu = [0x0a, 0x03, 0x00, 0x00, 0x00]; // sequence header (type=1, has_size=1, size=3)
  const frameObu = [0x32, 0x02, 0xde, 0xad]; // frame (type=6, has_size=1, size=2)
  const av1Samples = [
    { data: Uint8Array.from([...tdObu, ...seqObu, ...frameObu]), key: true, pts: 0, duration: 1001 },
    { data: Uint8Array.from(frameObu), key: false, pts: 1001, duration: 1001 },
  ];
  const av1Blob = muxMp4(
    { codec: 'av1', codecString: 'av01.0.04M.08', width: 640, height: 480, timescale: 60000, sar: [1, 1], colour, description: null },
    av1Samples,
  );
  const av1Bytes = new Uint8Array(await av1Blob.arrayBuffer());
  const av1Track = readVideoTrack(bytesSource(av1Bytes));
  assert.equal(av1Track.codec, 'av01');
  assert.equal(av1Track.sampleCount, 2);
  const av1cPos = Buffer.from(av1Bytes).indexOf('av1C');
  assert.ok(av1cPos > 0);
  // 4-byte av1C header (0x81, 0x04, 0x0c, 0x00) followed by the extracted 5-byte Sequence Header OBU
  assert.deepEqual([...av1Bytes.subarray(av1cPos + 4, av1cPos + 4 + 9)], [0x81, 0x04, 0x0c, 0x00, ...seqObu]);

  // Reordered B-frame PTS emits ctts and elst
  const bFrameSamples = [
    { data: samples[0]!.data, key: true, pts: 0, duration: 1001 },
    { data: samples[1]!.data, key: false, pts: 2002, duration: 1001 },
    { data: samples[2]!.data, key: false, pts: 1001, duration: 1001 },
  ];
  const bBlob = muxMp4(
    { codec: 'h264', codecString: 'avc1.64001f', width: 640, height: 480, timescale: 60000, sar: [1, 1], colour, description: Uint8Array.from([1, 0x64, 0, 0x1f, 0xff]) },
    bFrameSamples,
  );
  const bBytes = new Uint8Array(await bBlob.arrayBuffer());
  assert.equal(readVideoTrack(bytesSource(bBytes)).reordered, true);
  assert.ok(Buffer.from(bBytes).includes('elst'));
});

test('quality presets scale target bitrate by codec', () => {
  assert.ok(presetBitrate('h264', 'high') > presetBitrate('h264', 'balanced'));
  assert.ok(presetBitrate('h264', 'balanced') > presetBitrate('h264', 'small'));
  assert.ok(presetBitrate('h264', 'balanced') > presetBitrate('h265', 'balanced'));
  assert.ok(presetBitrate('h265', 'balanced') > presetBitrate('av1', 'balanced'));
});
