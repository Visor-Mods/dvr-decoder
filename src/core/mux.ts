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

export interface MuxConfig {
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
  const hi = Math.floor(v / 4294967296);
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
  let size = 8;
  for (const p of body) size += p.length;
  return concat(u32(size), ascii(type), ...body);
}

function fullBox(type: string, version: number, flags: number, ...body: Uint8Array[]): Uint8Array {
  const head = Uint8Array.from([version & 255, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255]);
  return box(type, head, ...body);
}

const IDENTITY_MATRIX = concat(
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
);

/** Finds the first AV1 Sequence Header OBU (obu_type = 1) inside a keyframe chunk, or null. */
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
    if (obuType === 1) return chunk.subarray(start, pos + size);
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
    0x81, // marker=1, version=1
    ((profile & 7) << 5) | (level & 31),
    ((tier & 1) << 7) | 0x0c, // 8-bit, 4:2:0 (subsampling_x=1, subsampling_y=1)
    0x00, // initial_presentation_delay_present=0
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

/** Muxes encoded WebCodecs samples into a faststart MP4 Blob (moov before mdat). */
export function muxMp4(config: MuxConfig, samples: MuxSample[]): Blob {
  if (!samples.length) throw new Error('Cannot mux an empty video.');

  const { codec, codecString, width, height, timescale, colour } = config;
  const g = gcd(config.sar[0], config.sar[1]);
  const sarH = Math.max(1, Math.round(config.sar[0] / g));
  const sarV = Math.max(1, Math.round(config.sar[1] / g));

  // Derive monotonic decode timestamps (DTS) and optional composition offsets (CTTS) for B-frames.
  const sortedPts = samples.map((s) => s.pts).sort((a, b) => a - b);
  const dts = sortedPts;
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
  const wideDuration = totalDuration > 0xffffffff;

  // ftyp
  const compatBrand = codec === 'h265' ? 'hvc1' : codec === 'av1' ? 'av01' : 'avc1';
  const ftyp = box('ftyp', ascii('isom'), u32(0x00000200), ascii('isom'), ascii('iso2'), ascii(compatBrand), ascii('mp41'));

  // Codec configuration box
  let configBox: Uint8Array;
  let sampleEntryType: string;
  if (codec === 'h264') {
    if (!config.description?.length) throw new Error('Encoder did not provide an H.264 avcC description.');
    sampleEntryType = 'avc1';
    configBox = box('avcC', config.description);
  } else if (codec === 'h265') {
    if (!config.description?.length) throw new Error('Encoder did not provide an H.265 hvcC description.');
    sampleEntryType = 'hvc1';
    configBox = box('hvcC', config.description);
  } else {
    sampleEntryType = 'av01';
    const firstKey = samples.find((s) => s.key)?.data ?? samples[0]!.data;
    const av1c = config.description && config.description.length >= 4 ? config.description : buildAv1C(codecString, firstKey);
    configBox = box('av1C', av1c);
  }

  const pasp = box('pasp', u32(sarH), u32(sarV));
  const colr = box(
    'colr',
    ascii('nclx'),
    u16(colour.primaries ?? 2),
    u16(colour.transfer ?? 2),
    u16(colour.matrix ?? 2),
    Uint8Array.from([colour.range === 2 ? 0x80 : 0x00]),
  );

  const visualEntry = box(
    sampleEntryType,
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // horizresolution 72 dpi
    u32(0x00480000), // vertresolution 72 dpi
    u32(0), // reserved
    u16(1), // frame_count
    new Uint8Array(32), // compressorname
    u16(0x0018), // depth = 24
    u16(0xffff), // pre_defined = -1
    configBox,
    pasp,
    colr,
  );
  const stsd = fullBox('stsd', 0, 0, u32(1), visualEntry);

  // stts
  const sttsRuns = runLengthEncode(deltas);
  const sttsBody = new Uint8Array(4 + sttsRuns.length * 8);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(0, sttsRuns.length);
  for (let i = 0; i < sttsRuns.length; i++) {
    sttsView.setUint32(4 + i * 8, sttsRuns[i]!.count);
    sttsView.setUint32(8 + i * 8, sttsRuns[i]!.value);
  }
  const stts = fullBox('stts', 0, 0, sttsBody);

  // ctts (only when B-frames reorder presentation timestamps)
  let ctts: Uint8Array | null = null;
  if (reordered) {
    const cttsRuns = runLengthEncode(rawOffsets.map((o) => o + shift));
    const cttsBody = new Uint8Array(4 + cttsRuns.length * 8);
    const cttsView = new DataView(cttsBody.buffer);
    cttsView.setUint32(0, cttsRuns.length);
    for (let i = 0; i < cttsRuns.length; i++) {
      cttsView.setUint32(4 + i * 8, cttsRuns[i]!.count);
      cttsView.setUint32(8 + i * 8, cttsRuns[i]!.value);
    }
    ctts = fullBox('ctts', 0, 0, cttsBody);
  }

  // stss (keyframes, 1-based)
  const keys: number[] = [];
  for (let i = 0; i < samples.length; i++) if (samples[i]!.key) keys.push(i + 1);
  const stssBody = new Uint8Array(4 + keys.length * 4);
  const stssView = new DataView(stssBody.buffer);
  stssView.setUint32(0, keys.length);
  for (let i = 0; i < keys.length; i++) stssView.setUint32(4 + i * 4, keys[i]!);
  const stss = fullBox('stss', 0, 0, stssBody);

  // stsc: single contiguous chunk holding all samples inside mdat
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1));

  // stsz
  const stszBody = new Uint8Array(8 + samples.length * 4);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(0, 0); // variable sample sizes
  stszView.setUint32(4, samples.length);
  let mdatDataSize = 0;
  for (let i = 0; i < samples.length; i++) {
    const len = samples[i]!.data.length;
    stszView.setUint32(8 + i * 4, len);
    mdatDataSize += len;
  }
  const stsz = fullBox('stsz', 0, 0, stszBody);

  const mdatExtended = mdatDataSize + 8 > 0xffffffff;
  const mdatHeader = mdatExtended ? concat(u32(1), ascii('mdat'), u64(mdatDataSize + 16)) : concat(u32(mdatDataSize + 8), ascii('mdat'));

  const buildMoov = (mdatOffset: number): Uint8Array => {
    const stco = fullBox('stco', 0, 0, u32(1), u32(mdatOffset));
    const stblChildren = ctts ? [stsd, stts, ctts, stss, stsc, stsz, stco] : [stsd, stts, stss, stsc, stsz, stco];
    const stbl = box('stbl', ...stblChildren);

    const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
    const dref = fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1));
    const dinf = box('dinf', dref);
    const minf = box('minf', vmhd, dinf, stbl);

    const mdhd = wideDuration
      ? fullBox('mdhd', 1, 0, u64(0), u64(0), u32(timescale), u64(totalDuration), u16(0x55c4), u16(0))
      : fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(totalDuration), u16(0x55c4), u16(0));
    const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('vide'), new Uint8Array(12), ascii('VideoHandler\0'));
    const mdia = box('mdia', mdhd, hdlr, minf);

    const displayWidth = Math.round(((width * sarH) / sarV) * 65536) >>> 0;
    const displayHeight = (height << 16) >>> 0;
    const tkhd = wideDuration
      ? fullBox('tkhd', 1, 3, u64(0), u64(0), u32(1), u32(0), u64(totalDuration), new Uint8Array(8), u16(0), u16(0), u16(0), u16(0), IDENTITY_MATRIX, u32(displayWidth), u32(displayHeight))
      : fullBox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(totalDuration), new Uint8Array(8), u16(0), u16(0), u16(0), u16(0), IDENTITY_MATRIX, u32(displayWidth), u32(displayHeight));

    const edts = shift > 0
      ? box(
          'edts',
          wideDuration
            ? fullBox('elst', 1, 0, u32(1), u64(totalDuration), u64(shift), u16(1), u16(0))
            : fullBox('elst', 0, 0, u32(1), u32(totalDuration), u32(shift), u16(1), u16(0)),
        )
      : null;
    const trak = edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);

    const mvhd = wideDuration
      ? fullBox('mvhd', 1, 0, u64(0), u64(0), u32(timescale), u64(totalDuration), u32(0x00010000), u16(0x0100), new Uint8Array(10), IDENTITY_MATRIX, new Uint8Array(24), u32(2))
      : fullBox('mvhd', 0, 0, u32(0), u32(0), u32(timescale), u32(totalDuration), u32(0x00010000), u16(0x0100), new Uint8Array(10), IDENTITY_MATRIX, new Uint8Array(24), u32(2));

    return box('moov', mvhd, trak);
  };

  // Measure moov once with a placeholder offset, then emit with the exact mdat payload offset.
  const dummyMoov = buildMoov(0);
  const moov = buildMoov(ftyp.length + dummyMoov.length + mdatHeader.length);

  const parts: BlobPart[] = [ftyp as BlobPart, moov as BlobPart, mdatHeader as BlobPart];
  for (const s of samples) parts.push(s.data as BlobPart);
  return new Blob(parts, { type: 'video/mp4' });
}
