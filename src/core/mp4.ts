/** The video track of an MP4 file: where its samples lie and how long each lasts. */
import { type ByteSource, RecordingError } from './source.ts';

export interface VideoTrack {
  /** Sample entry type, 'hvc1' or 'hev1' for the recorder's files. */
  codec: string;
  width: number;
  height: number;
  /** Units per second of `deltas`. */
  timescale: number;
  /** When the track was made, in milliseconds since 1970, or null when its header holds no date. */
  created: number | null;
  sampleCount: number;
  offsets: Float64Array;
  sizes: Uint32Array;
  /** Duration of each sample. */
  deltas: Float64Array;
  /** 1 where decoding can start. */
  sync: Uint8Array;
  /** True when samples are not stored in display order. */
  reordered: boolean;
  hvcC: Uint8Array | null;
  /** Pixel shape from the sample entry: [horizontal, vertical] spacing. */
  pasp: [number, number] | null;
}

interface Box {
  type: string;
  start: number;
  end: number;
}

const MAX_MOOV = 512 << 20;            // 512 MiB cap on moov index size
const VISUAL_ENTRY_FIXED_BYTES = 78;   // ISO/IEC 14496-12 VisualSampleEntry fixed fields before child boxes
const VISUAL_WIDTH_OFFSET = 24;
const VISUAL_HEIGHT_OFFSET = 26;
const SECONDS_1904_TO_1970 = 2082844800; // MP4 dates count seconds from the start of 1904 (UTC)
const CLOCK_SET_AFTER = Date.UTC(2020, 0, 1); // the recorder's own test: a clock reading earlier was never set
const LAST_DATE = Date.UTC(9999, 11, 31);

/** `ms` since 1970 when it can be a real date, null when it comes from a clock that was never set (or is no date at all). */
export function knownDate(ms: number): number | null {
  return ms > CLOCK_SET_AFTER && ms < LAST_DATE ? ms : null;
}

/** A date of an MP4 header (seconds since 1904) in milliseconds since 1970, null when the header holds none. */
export function headerDate(seconds: number): number | null {
  return knownDate((seconds - SECONDS_1904_TO_1970) * 1000);
}

function fourcc(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
}

function u32(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
}

function u64(b: Uint8Array, at: number): number {
  return u32(b, at) * 4294967296 + u32(b, at + 4);
}

function boxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32(b, pos);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = u64(b, pos + 8);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    out.push({ type: fourcc(b, pos + 4), start: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}

function child(b: Uint8Array, parent: Box, type: string): Box | undefined {
  return boxes(b, parent.start, parent.end).find((x) => x.type === type);
}

function readMoov(src: ByteSource): Uint8Array {
  let pos = 0;
  let fragmented = false;
  while (pos + 8 <= src.size) {
    const head = src.read(pos, Math.min(16, src.size - pos));
    let size = u32(head, 0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1 && head.length >= 16) {
      size = u64(head, 8);
      header = 16;
    } else if (size === 0) {
      size = src.size - pos;
    }
    if (size < header) break;
    if (type === 'moof') fragmented = true;
    if (type === 'moov') {
      if (pos + size > src.size) break;
      if (size > MAX_MOOV) throw new RecordingError('This MP4 index is too large to read in the browser.');
      return src.read(pos + header, size - header).slice();
    }
    pos += size;
  }
  if (fragmented) throw new RecordingError('This is a fragmented MP4, not a standard recording from the goggles.');
  throw new RecordingError("Couldn't find an MP4 index — this either isn't an MP4 file, or the recording wasn't finalized cleanly.");
}

export function readVideoTrack(src: ByteSource): VideoTrack {
  const moov = readMoov(src);
  for (const trak of boxes(moov, 0, moov.length)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(moov, trak, 'mdia');
    const hdlr = mdia && child(moov, mdia, 'hdlr');
    if (!mdia || !hdlr || hdlr.end - hdlr.start < 12 || fourcc(moov, hdlr.start + 8) !== 'vide') continue;
    const mdhd = child(moov, mdia, 'mdhd');
    const minf = child(moov, mdia, 'minf');
    const stbl = minf && child(moov, minf, 'stbl');
    if (!mdhd || !stbl) continue;
    return readTrack(moov, mdhd, stbl, src.size);
  }
  throw new RecordingError('No video track found in this file.');
}

function readTrack(b: Uint8Array, mdhd: Box, stbl: Box, fileSize: number): VideoTrack {
  const damaged = () => new RecordingError('This MP4 file looks corrupted.');
  const timescale = b[mdhd.start] === 1 ? u32(b, mdhd.start + 20) : u32(b, mdhd.start + 12);
  if (!timescale) throw damaged();
  // The recorder writes 0 while the goggles' clock has not been set.
  const created = headerDate(b[mdhd.start] === 1 ? u64(b, mdhd.start + 4) : u32(b, mdhd.start + 4));

  const table = new Map<string, Box>();
  for (const x of boxes(b, stbl.start, stbl.end)) if (!table.has(x.type)) table.set(x.type, x);
  const stsd = table.get('stsd');
  const stts = table.get('stts');
  const stsz = table.get('stsz');
  const stsc = table.get('stsc');
  const stco = table.get('stco') ?? table.get('co64');
  if (!stsd || !stts || !stsz || !stsc || !stco) throw damaged();
  const wide = stco.type === 'co64';

  // Sample description: one visual sample entry, its child boxes follow the 78 fixed bytes.
  if (u32(b, stsd.start + 4) !== 1) {
    throw new RecordingError("This file switches video formats mid-stream, which Visor recordings don't do.");
  }
  const entry = boxes(b, stsd.start + 8, stsd.end)[0];
  if (!entry || entry.end - entry.start < VISUAL_ENTRY_FIXED_BYTES) throw damaged();
  const codec = fourcc(b, entry.start - 4);
  const width = (b[entry.start + VISUAL_WIDTH_OFFSET]! << 8) | b[entry.start + VISUAL_WIDTH_OFFSET + 1]!;
  const height = (b[entry.start + VISUAL_HEIGHT_OFFSET]! << 8) | b[entry.start + VISUAL_HEIGHT_OFFSET + 1]!;
  let hvcC: Uint8Array | null = null;
  let pasp: [number, number] | null = null;
  for (const x of boxes(b, entry.start + VISUAL_ENTRY_FIXED_BYTES, entry.end)) {
    if (x.type === 'hvcC') hvcC = b.slice(x.start, x.end);
    if (x.type === 'pasp' && x.end - x.start >= 8) pasp = [u32(b, x.start), u32(b, x.start + 4)];
  }

  // Sizes.
  const uniform = u32(b, stsz.start + 4);
  const sampleCount = u32(b, stsz.start + 8);
  if (!uniform && stsz.start + 12 + 4 * sampleCount > stsz.end) throw damaged();
  const sizes = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) sizes[i] = uniform || u32(b, stsz.start + 12 + 4 * i);

  // Offsets: chunks from stco, samples per chunk from stsc.
  const chunkCount = u32(b, stco.start + 4);
  const runs = u32(b, stsc.start + 4);
  const chunkEntryBytes = wide ? 8 : 4;
  const stcoPastEnd = stco.start + 8 + chunkEntryBytes * chunkCount > stco.end;
  const stscPastEnd = stsc.start + 8 + 12 * runs > stsc.end;
  if (stcoPastEnd || stscPastEnd) throw damaged();
  const offsets = new Float64Array(sampleCount);
  let sample = 0;
  for (let r = 0; r < runs && sample < sampleCount; r++) {
    const first = u32(b, stsc.start + 8 + 12 * r);
    const perChunk = u32(b, stsc.start + 12 + 12 * r);
    const next = r + 1 < runs ? u32(b, stsc.start + 8 + 12 * (r + 1)) : chunkCount + 1;
    if (first < 1 || next < first || !perChunk) throw damaged();
    for (let c = first; c < next && c <= chunkCount && sample < sampleCount; c++) {
      const chunkPos = stco.start + 8 + chunkEntryBytes * (c - 1);
      let at = wide ? u64(b, chunkPos) : u32(b, chunkPos);
      for (let k = 0; k < perChunk && sample < sampleCount; k++) {
        offsets[sample] = at;
        at += sizes[sample]!;
        sample++;
      }
    }
  }
  if (sample !== sampleCount) throw damaged();
  for (let i = 0; i < sampleCount; i++) {
    if (offsets[i]! + sizes[i]! > fileSize) {
      throw new RecordingError('This file looks truncated — try copying it from the SD card again.');
    }
  }

  // Durations.
  const deltas = new Float64Array(sampleCount);
  const timeRuns = u32(b, stts.start + 4);
  if (stts.start + 8 + 8 * timeRuns > stts.end) throw damaged();
  sample = 0;
  let last = 0;
  for (let r = 0; r < timeRuns && sample < sampleCount; r++) {
    const count = u32(b, stts.start + 8 + 8 * r);
    last = u32(b, stts.start + 12 + 8 * r);
    for (let k = 0; k < count && sample < sampleCount; k++) deltas[sample++] = last;
  }
  while (sample < sampleCount) deltas[sample++] = last;

  // Sync samples: all of them when the table is absent.
  const stss = table.get('stss');
  const sync = new Uint8Array(sampleCount).fill(stss ? 0 : 1);
  if (stss) {
    const count = u32(b, stss.start + 4);
    if (stss.start + 8 + 4 * count > stss.end) throw damaged();
    for (let i = 0; i < count; i++) {
      const number = u32(b, stss.start + 8 + 4 * i);
      if (number >= 1 && number <= sampleCount) sync[number - 1] = 1;
    }
  }

  // Display order differs from file order when any composition offset is not zero.
  let reordered = false;
  const ctts = table.get('ctts');
  if (ctts) {
    const count = Math.min(u32(b, ctts.start + 4), Math.floor((ctts.end - ctts.start - 8) / 8));
    for (let i = 0; i < count && !reordered; i++) reordered = u32(b, ctts.start + 12 + 8 * i) !== 0;
  }

  return { codec, width, height, timescale, created, sampleCount, offsets, sizes, deltas, sync, reordered, hvcC, pasp };
}
