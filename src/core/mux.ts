/** Minimal ISOBMFF MP4 muxer (faststart) for single-track WebCodecs H.264, H.265, and AV1 video. */
import type { Codec } from './codecs.ts';
import type { Colour } from './recording.ts';

export interface MuxSample {
  data: Uint8Array;
  key: boolean;
  /** Presentation timestamp in track timescale units. */
  pts: number;
  /** Frame duration in track timescale units. */
  duration: number;
}

interface MuxConfig {
  codec: Codec;
  codecString: string;
  width: number;
  height: number;
  timescale: number;
  /** Output pixel aspect ratio [hSpacing, vSpacing]. */
  sar: [number, number];
  colour: Colour;
  /** Raw codec config box payload (avcC, hvcC, or av1C), if provided by WebCodecs. */
  description: Uint8Array | null;
}

// ISO/IEC 14496-12 (ISOBMFF) constants.
const UINT32_MAX = 0xffffffff;
const UINT32_MODULO = 4294967296;      // 2^32 for splitting 64-bit box sizes/timestamps
const FTYP_MINOR_VERSION = 0x00000200; // standard minor_version 512 for isom
const FIXED_16_16_ONE = 0x00010000;    // 1.0 in 16.16 fixed point (rate, matrix scale, display scale)
const FIXED_2_30_ONE = 0x40000000;     // 1.0 in 2.30 fixed point (bottom-right matrix element)
const FIXED_8_8_ONE = 0x0100;          // 1.0 in 8.8 fixed point (mvhd volume)
const DPI_72_FIXED = 0x00480000;       // 72.0 dpi in 16.16 fixed point (VisualSampleEntry)
const COLOR_DEPTH_24 = 0x0018;         // 24-bit colour without alpha (VisualSampleEntry)
const LANGUAGE_UND = 0x55c4;           // ISO-639-2/T "und" packed into three 5-bit codes
const TKHD_ENABLED_IN_MOVIE = 3;       // track_enabled (1) | track_in_movie (2)
const BOX_HEADER_BYTES = 8;
const BOX_EXTENDED_HEADER_BYTES = 16;

// ITU-T H.273 / MP4 colr box constants.
const H273_UNSPECIFIED = 2;
const H273_FULL_RANGE = 2;
const COLR_FULL_RANGE_FLAG = 0x80;

// AV1-ISOBMFF av1C configuration record constants (Section 2.3.3).
const OBU_SEQUENCE_HEADER = 1;
const AV1C_MARKER_VERSION = 0x81;      // marker = 1 (bit 7), version = 1 (bits 0..6)
const AV1C_8BIT_420 = 0x0c;            // high_bitdepth=0, monochrome=0, subsampling_x=1, subsampling_y=1
const AV1C_MIN_BYTES = 4;

const COMPAT_BRAND: Record<Codec, string> = {
  h264: 'avc1',
  h265: 'hvc1',
  av1: 'av01',
};

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) [x, y] = [y, x % y];
  return x || 1;
}

function u16(v: number): Uint8Array {
  return Uint8Array.from([(v >>> 8) & 255, v & 255]);
}

function u32(v: number): Uint8Array {
  return Uint8Array.from([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
}

function u64(v: number): Uint8Array {
  const hi = Math.floor(v / UINT32_MODULO);
  const lo = v >>> 0;
  return concat(u32(hi), u32(lo));
}

function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function box(type: string, ...body: Uint8Array[]): Uint8Array {
  let size = BOX_HEADER_BYTES;
  for (const p of body) size += p.length;
  return concat(u32(size), ascii(type), ...body);
}

function fullBox(type: string, version: number, flags: number, ...body: Uint8Array[]): Uint8Array {
  const head = Uint8Array.from([version & 255, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255]);
  return box(type, head, ...body);
}

const IDENTITY_MATRIX = concat(
  u32(FIXED_16_16_ONE), u32(0), u32(0),
  u32(0), u32(FIXED_16_16_ONE), u32(0),
  u32(0), u32(0), u32(FIXED_2_30_ONE),
);

/** Finds the first AV1 Sequence Header OBU inside a keyframe chunk, or null. */
function findAv1SequenceHeaderObu(chunk: Uint8Array): Uint8Array | null {
  let pos = 0;
  while (pos < chunk.length) {
    const start = pos;
    const header = chunk[pos++]!;
    const obuType = (header >> 3) & 0x0f;
    const hasExtension = (header >> 2) & 1;
    const hasSize = (header >> 1) & 1;
    if (hasExtension) {
      if (pos >= chunk.length) return null;
      pos++;
    }
    let size = chunk.length - pos;
    if (hasSize) {
      size = 0;
      for (let i = 0; i < 8; i++) {
        if (pos >= chunk.length) return null;
        const b = chunk[pos++]!;
        size |= (b & 0x7f) << (7 * i);
        if (!(b & 0x80)) break;
      }
    }
    if (pos + size > chunk.length) return null;
    if (obuType === OBU_SEQUENCE_HEADER) return chunk.subarray(start, pos + size);
    pos += size;
  }
  return null;
}

/** Synthesizes an AV1 Codec Configuration Record (av1C) when WebCodecs omits metadata.description. */
function buildAv1C(codecString: string, firstKey: Uint8Array | null): Uint8Array {
  // Parse av01.<profile>.<level><tier>.<bitDepth>, e.g. av01.0.04M.08
  const parts = codecString.split('.');
  const profile = Number(parts[1] ?? 0) & 7;
  const levelTier = parts[2] ?? '04M';
  const level = parseInt(levelTier.slice(0, 2), 10) || 4;
  const tier = levelTier[2] === 'H' ? 1 : 0;
  const seqObu = firstKey ? findAv1SequenceHeaderObu(firstKey) : null;
  const header = Uint8Array.from([
    AV1C_MARKER_VERSION,
    ((profile & 7) << 5) | (level & 31),
    ((tier & 1) << 7) | AV1C_8BIT_420,
    0x00, // initial_presentation_delay_present = 0
  ]);
  return seqObu ? concat(header, seqObu) : header;
}

function runLengthEncode(values: number[]): { count: number; value: number }[] {
  const runs: { count: number; value: number }[] = [];
  for (const v of values) {
    const last = runs[runs.length - 1];
    if (last && last.value === v) last.count++;
    else runs.push({ count: 1, value: v });
  }
  return runs;
}

/** Serializes an stts or ctts run-length table box. */
function buildRunLengthBox(type: 'stts' | 'ctts', values: number[]): Uint8Array {
  const runs = runLengthEncode(values);
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i]!.count);
    view.setUint32(8 + i * 8, runs[i]!.value);
  }
  return fullBox(type, 0, 0, body);
}

function buildCodecConfig(config: MuxConfig, samples: MuxSample[]): { entryType: string; configBox: Uint8Array } {
  if (config.codec === 'h264') {
    if (!config.description?.length) throw new Error('Encoder did not provide an H.264 avcC description.');
    return { entryType: 'avc1', configBox: box('avcC', config.description) };
  }
  if (config.codec === 'h265') {
    if (!config.description?.length) throw new Error('Encoder did not provide an H.265 hvcC description.');
    return { entryType: 'hvc1', configBox: box('hvcC', config.description) };
  }
  const firstKey = samples.find((s) => s.key)?.data ?? samples[0]!.data;
  const hasDescription = config.description !== null && config.description.length >= AV1C_MIN_BYTES;
  const av1c = hasDescription ? config.description! : buildAv1C(config.codecString, firstKey);
  return { entryType: 'av01', configBox: box('av1C', av1c) };
}

function buildStsd(config: MuxConfig, samples: MuxSample[], sarH: number, sarV: number): Uint8Array {
  const { entryType, configBox } = buildCodecConfig(config, samples);
  const { colour } = config;
  const pasp = box('pasp', u32(sarH), u32(sarV));
  const fullRangeByte = colour.range === H273_FULL_RANGE ? COLR_FULL_RANGE_FLAG : 0x00;
  const colr = box(
    'colr',
    ascii('nclx'),
    u16(colour.primaries ?? H273_UNSPECIFIED),
    u16(colour.transfer ?? H273_UNSPECIFIED),
    u16(colour.matrix ?? H273_UNSPECIFIED),
    Uint8Array.from([fullRangeByte]),
  );

  const visualEntry = box(
    entryType,
    new Uint8Array(6),  // reserved
    u16(1),             // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(config.width),
    u16(config.height),
    u32(DPI_72_FIXED),  // horizresolution
    u32(DPI_72_FIXED),  // vertresolution
    u32(0),             // reserved
    u16(1),             // frame_count
    new Uint8Array(32), // compressorname
    u16(COLOR_DEPTH_24),
    u16(0xffff),        // pre_defined = -1
    configBox,
    pasp,
    colr,
  );
  return fullBox('stsd', 0, 0, u32(1), visualEntry);
}

function buildStss(samples: MuxSample[]): Uint8Array {
  const keys: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i]!.key) keys.push(i + 1);
  }
  const body = new Uint8Array(4 + keys.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, keys.length);
  for (let i = 0; i < keys.length; i++) view.setUint32(4 + i * 4, keys[i]!);
  return fullBox('stss', 0, 0, body);
}

function buildStsz(samples: MuxSample[]): { box: Uint8Array; mdatDataSize: number } {
  const body = new Uint8Array(8 + samples.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0); // variable sample sizes
  view.setUint32(4, samples.length);
  let mdatDataSize = 0;
  for (let i = 0; i < samples.length; i++) {
    const len = samples[i]!.data.length;
    view.setUint32(8 + i * 4, len);
    mdatDataSize += len;
  }
  return { box: fullBox('stsz', 0, 0, body), mdatDataSize };
}

/** Muxes encoded WebCodecs samples into a faststart MP4 Blob (moov before mdat). */
export function muxMp4(config: MuxConfig, samples: MuxSample[]): Blob {
  if (!samples.length) throw new Error('Cannot mux an empty video.');

  const { codec, width, height, timescale } = config;
  const g = gcd(config.sar[0], config.sar[1]);
  const sarH = Math.max(1, Math.round(config.sar[0] / g));
  const sarV = Math.max(1, Math.round(config.sar[1] / g));

  // Derive monotonic decode timestamps (DTS) and optional composition offsets (CTTS) for B-frames.
  const dts = samples.map((s) => s.pts).sort((a, b) => a - b);
  let minOffset = 0;
  let reordered = false;
  const rawOffsets = new Array<number>(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const off = samples[i]!.pts - dts[i]!;
    rawOffsets[i] = off;
    if (off !== 0) reordered = true;
    if (off < minOffset) minOffset = off;
  }
  const shift = minOffset < 0 ? -minOffset : 0;

  const deltas = new Array<number>(samples.length);
  for (let i = 0; i < samples.length - 1; i++) {
    deltas[i] = Math.max(1, dts[i + 1]! - dts[i]!);
  }
  deltas[samples.length - 1] = Math.max(1, samples[samples.length - 1]!.duration);
  const totalDuration = deltas.reduce((sum, d) => sum + d, 0);
  const wideDuration = totalDuration > UINT32_MAX;
  const version = wideDuration ? 1 : 0;
  const uTime = (v: number) => (wideDuration ? u64(v) : u32(v));

  const ftyp = box(
    'ftyp',
    ascii('isom'),
    u32(FTYP_MINOR_VERSION),
    ascii('isom'),
    ascii('iso2'),
    ascii(COMPAT_BRAND[codec]),
    ascii('mp41'),
  );

  const stsd = buildStsd(config, samples, sarH, sarV);
  const stts = buildRunLengthBox('stts', deltas);
  const ctts = reordered ? buildRunLengthBox('ctts', rawOffsets.map((o) => o + shift)) : null;
  const stss = buildStss(samples);
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const { box: stsz, mdatDataSize } = buildStsz(samples);

  const mdatHeader =
    mdatDataSize + BOX_HEADER_BYTES > UINT32_MAX
      ? concat(u32(1), ascii('mdat'), u64(mdatDataSize + BOX_EXTENDED_HEADER_BYTES))
      : concat(u32(mdatDataSize + BOX_HEADER_BYTES), ascii('mdat'));

  const buildMoov = (mdatOffset: number): Uint8Array => {
    const stco = fullBox('stco', 0, 0, u32(1), u32(mdatOffset));
    const stblChildren = ctts ? [stsd, stts, ctts, stss, stsc, stsz, stco] : [stsd, stts, stss, stsc, stsz, stco];
    const stbl = box('stbl', ...stblChildren);

    const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
    const dref = fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1));
    const minf = box('minf', vmhd, box('dinf', dref), stbl);

    const mdhd = fullBox('mdhd', version, 0, uTime(0), uTime(0), u32(timescale), uTime(totalDuration), u16(LANGUAGE_UND), u16(0));
    const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('vide'), new Uint8Array(12), ascii('VideoHandler\0'));
    const mdia = box('mdia', mdhd, hdlr, minf);

    const displayWidth = Math.round(((width * sarH) / sarV) * FIXED_16_16_ONE) >>> 0;
    const displayHeight = (height << 16) >>> 0;
    const tkhd = fullBox(
      'tkhd', version, TKHD_ENABLED_IN_MOVIE,
      uTime(0), uTime(0), u32(1), u32(0), uTime(totalDuration),
      new Uint8Array(8), u16(0), u16(0), u16(0), u16(0),
      IDENTITY_MATRIX, u32(displayWidth), u32(displayHeight),
    );

    let trak: Uint8Array;
    if (shift > 0) {
      const elst = fullBox('elst', version, 0, u32(1), uTime(totalDuration), uTime(shift), u16(1), u16(0));
      trak = box('trak', tkhd, box('edts', elst), mdia);
    } else {
      trak = box('trak', tkhd, mdia);
    }

    const mvhd = fullBox(
      'mvhd', version, 0,
      uTime(0), uTime(0), u32(timescale), uTime(totalDuration),
      u32(FIXED_16_16_ONE), u16(FIXED_8_8_ONE), new Uint8Array(10),
      IDENTITY_MATRIX, new Uint8Array(24), u32(2),
    );

    return box('moov', mvhd, trak);
  };

  // Measure moov once with a placeholder offset, then emit with the exact mdat payload offset.
  const dummyMoov = buildMoov(0);
  const moov = buildMoov(ftyp.length + dummyMoov.length + mdatHeader.length);

  const parts: BlobPart[] = [ftyp as BlobPart, moov as BlobPart, mdatHeader as BlobPart];
  for (const s of samples) parts.push(s.data as BlobPart);
  return new Blob(parts, { type: 'video/mp4' });
}
