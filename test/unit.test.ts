// Checks that need nothing but Node: the same cases as the reference script's --selftest, and a few of this tool's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, encodeArgs, outputName } from '../src/core/args.ts';
import { Fields } from '../src/core/fields.ts';
import { containerBytes, fitBitrate, lowerBitrate } from '../src/core/fit.ts';
import { FrameSource } from '../src/core/frames.ts';
import { annexB, parseHvcC } from '../src/core/hevc.ts';
import { headerDate, knownDate } from '../src/core/mp4.ts';
import { BLACK, FIELD, type Kind, type Lines, LOWER, type Mark, MarkReader, NOLINES, NOTICE, parseMark, REPEAT, UPPER } from '../src/core/marks.ts';
import { describe, type Plan, planSlots, type Slot, spansOf } from '../src/core/plan.ts';
import type { Recording } from '../src/core/recording.ts';

const f = (field: number, lines: Lines, epoch = 1): Mark => ({ lines, kind: FIELD, field, epoch });
const fieldMarks = (parities: string) => [...parities].map((c, k) => f(k, Number(c) as Lines));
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

test('a lasting parity flip without a cut gets one extra period once the fields settle', () => {
  const marks = fieldMarks('01010110001010101');
  const flip = planSlots(marks, ones(marks.length));
  assert.ok(alternating(flip.slots));
  assert.deepEqual([flip.counts.insert, flip.counts.shift], [1, 2]);
  assert.deepEqual(flip.slots[9], { picture: 9, parity: LOWER, make: 'insert' });

  const lone = planSlots(fieldMarks('01010001010101'), ones(14));
  assert.ok(alternating(lone.slots));
  assert.deepEqual([lone.counts.insert, lone.counts.shift], [0, 1]);
});

test('a flip needs four more alternating fields to confirm it', () => {
  const short = planSlots(fieldMarks('011010'), ones(6));
  assert.deepEqual([short.counts.insert, short.counts.shift], [0, 4]);
  const confirmed = planSlots(fieldMarks('0110101'), ones(7));
  assert.deepEqual([confirmed.counts.insert, confirmed.counts.shift], [1, 0]);
});

test('a held picture anywhere in the five fields can restore parity without an insert', () => {
  const marks = fieldMarks('01101010');
  for (let held = 2; held <= 6; held++) {
    const spans = ones(marks.length);
    spans[held] = 2;
    const plan = planSlots(marks, spans);
    assert.ok(alternating(plan.slots));
    assert.deepEqual([plan.slots.length, plan.counts.insert, plan.counts.held], [9, 0, 1]);
    assert.equal(plan.slots[held + 1]!.make, 'as-is');
  }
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

test('leading notice card pictures are left out regardless of duration', () => {
  const card = m(NOLINES, NOTICE, 0, 0);
  const marks = [...new Array<Mark>(60).fill(card), ...Array.from({ length: 6 }, (_, k) => f(100 + k, (k % 2) as Lines))];
  const plan = planSlots(marks, ones(66));
  assert.equal(plan.order, UPPER);
  assert.ok(alternating(plan.slots));
  assert.deepEqual([plan.slots.length, plan.counts.notice, plan.counts['as-is']], [6, 60, 6]);
  assert.deepEqual(plan.slots.map((s) => s.picture), [60, 61, 62, 63, 64, 65]);

  // Single notice sample lasting a full second (span 60) gets no slots and counts zero held periods.
  const singleMarks = [card, f(7, 1), f(8, 0)];
  const singleSpans = [60, 1, 1];
  const single = planSlots(singleMarks, singleSpans);
  assert.equal(single.order, LOWER);
  assert.deepEqual([single.slots.length, single.counts.notice, single.counts.held], [2, 1, 0]);
  assert.deepEqual(single.slots[0], { picture: 1, parity: LOWER, make: 'as-is' });
  assert.match(describe(singleMarks, singleSpans, single), /1 of the notice; 0 places .* 0 held field periods/);
  assert.match(describe(marks, ones(66), plan), /60 of the notice/);
  assert.match(describe(marks, ones(66), plan), /60 notice pictures left out/);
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
  assert.deepEqual(parseMark(markNal('1xi0000000000000000')), { lines: NOLINES, kind: NOTICE, field: 0, epoch: 0 });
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
  // With 6% two-pass headroom we intentionally undershoot so pass 2 lands under the cap without retrying.
  const kbps = fitBitrate(10e6, 10800, 180)!;
  assert.ok(kbps > 395 && kbps < 444, String(kbps));
  assert.ok(((kbps * 1000) / 8) * 180 + containerBytes(10800) < 10e6);
  assert.equal(fitBitrate(10e3, 548, 9), null);
  assert.equal(fitBitrate(10e6, 0, 0), null);
  // After an overshoot, the retry cuts proportionally plus an extra 7% safety margin.
  assert.ok(lowerBitrate(1000, 10.5e6, 10e6) < (1000 * 10) / 10.5);
  assert.equal(lowerBitrate(1000, 10_000_001, 10e6), 929);
  assert.equal(lowerBitrate(2, 10.01e6, 10e6), 1);
});

test('the encoder is told a quality, a bitrate, or one of the two runs for a size limit', () => {
  const recording = {
    width: 640, height: 240, track: { timescale: 60000 }, tick: 1001, sar: [1, 2], created: null,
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

  // A dated recording dates the MP4 (not the bare stream of the measuring run); an undated one says nothing.
  assert.ok(!quality.includes('-metadata') && !second.includes('-metadata'));
  const dated = { ...recording, created: Date.UTC(2026, 11, 9, 14, 9, 55) } as Recording;
  const withDate = encodeArgs(dated, plan, DEFAULT_SETTINGS, '/in', '/out.mp4');
  assert.equal(after(withDate, '-metadata'), 'creation_time=2026-12-09T14:09:55.000Z');
  assert.deepEqual(withDate.slice(-3), ['-movflags', '+faststart', '/out.mp4']);
  assert.equal(after(encodeArgs(dated, plan, DEFAULT_SETTINGS, '/in', '/out.mp4', { run: 2, log: '/pass', bitrate: 410 }), '-metadata'), after(withDate, '-metadata'));
  assert.ok(!encodeArgs(dated, plan, DEFAULT_SETTINGS, '/in', '/size', { run: 1, log: '/pass' }).includes('-metadata'));
});

test("a recording's date: the header's seconds since 1904, none from a clock that was never set", () => {
  assert.equal(headerDate(3879670195), Date.UTC(2026, 11, 9, 14, 9, 55));   // as the recorder wrote it
  assert.equal(headerDate(0), null);                                         // the recorder's "clock not set"
  assert.equal(headerDate(2082844800 + 946684800), null);                    // 2000-01-01
  assert.equal(headerDate(2 ** 63), null);                                   // nothing a date could be
  assert.equal(knownDate(Date.UTC(2026, 11, 9)), Date.UTC(2026, 11, 9));
  assert.equal(knownDate(0), null);
  assert.equal(knownDate(Date.UTC(1980, 0, 1)), null);                       // where FAT starts counting
});
