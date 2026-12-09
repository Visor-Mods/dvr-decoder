/** What this tool needs from an HEVC stream as it lies in an MP4: its NALs, its parameter sets, its colour tags. */
import { RecordingError } from './source.ts';

export interface HvcConfig {
  /** Bytes of the length in front of every NAL of a sample. */
  lengthSize: number;
  /** VPS, SPS, PPS (and whatever else the file keeps with them), without start codes. */
  parameterSets: Uint8Array[];
  sps: Uint8Array | null;
}

// ISO/IEC 14496-15 HEVCDecoderConfigurationRecord & ITU-T H.265 constants.
const HVCC_HEADER_BYTES = 23;
const NAL_SPS = 33;
const SAR_EXTENDED = 255;

export function parseHvcC(data: Uint8Array): HvcConfig {
  const damaged = new RecordingError("This file's video header looks corrupted.");
  if (data.length < HVCC_HEADER_BYTES) throw damaged;
  const lengthSize = (data[21]! & 3) + 1;
  const parameterSets: Uint8Array[] = [];
  let sps: Uint8Array | null = null;
  let pos = HVCC_HEADER_BYTES;
  for (let a = 0; a < data[22]!; a++) {
    if (pos + 3 > data.length) throw damaged;
    const type = data[pos]! & 63;
    const count = (data[pos + 1]! << 8) | data[pos + 2]!;
    pos += 3;
    for (let i = 0; i < count; i++) {
      if (pos + 2 > data.length) throw damaged;
      const length = (data[pos]! << 8) | data[pos + 1]!;
      pos += 2;
      if (pos + length > data.length) throw damaged;
      const nal = data.subarray(pos, pos + length);
      parameterSets.push(nal);
      if (type === NAL_SPS && !sps) sps = nal;
      pos += length;
    }
  }
  return { lengthSize, parameterSets, sps };
}

/** Calls `each` with every NAL of a sample (no length, no start code). False when the lengths do not fit the sample. */
export function eachNal(sample: Uint8Array, lengthSize: number, each: (nal: Uint8Array) => void): boolean {
  let pos = 0;
  while (pos + lengthSize <= sample.length) {
    let length = 0;
    for (let i = 0; i < lengthSize; i++) length = length * 256 + sample[pos + i]!;
    pos += lengthSize;
    if (pos + length > sample.length) return false;
    each(sample.subarray(pos, pos + length));
    pos += length;
  }
  return pos === sample.length;
}

export function nalType(nal: Uint8Array): number {
  return (nal[0]! >> 1) & 63;
}

/** Appends the NALs of `samples` to the parameter sets, each behind a start code: a stream a decoder can take from its first byte. */
export function annexB(config: HvcConfig, samples: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const set of config.parameterSets) total += 4 + set.length;
  for (const sample of samples) {
    // One start code per NAL: at most one byte more than its length field when that is 3 bytes, three more at 1 byte.
    if (!eachNal(sample, config.lengthSize, (nal) => (total += 4 + nal.length))) {
      throw new RecordingError('A frame in this file looks corrupted.');
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  const put = (nal: Uint8Array) => {
    out[pos + 3] = 1;
    out.set(nal, pos + 4);
    pos += 4 + nal.length;
  };
  for (const set of config.parameterSets) put(set);
  for (const sample of samples) eachNal(sample, config.lengthSize, put);
  return out;
}

/** Colour tags and pixel shape as the stream declares them. A number is the code of ITU-T H.273; 2 means unspecified. */
interface Vui {
  sar: [number, number] | null;
  fullRange: boolean | null;
  primaries: number | null;
  transfer: number | null;
  matrix: number | null;
}

const SAR_TABLE: [number, number][] = [
  [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11],
  [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1],
];

class Bits {
  private readonly b: Uint8Array;
  private at = 0;

  constructor(rbsp: Uint8Array) {
    this.b = rbsp;
  }

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.at >> 3;
      if (byte >= this.b.length) throw new RangeError('past the end');
      v = v * 2 + ((this.b[byte]! >> (7 - (this.at & 7))) & 1);
      this.at++;
    }
    return v;
  }

  skip(n: number): void {
    this.at += n;
    if (this.at > this.b.length * 8) throw new RangeError('past the end');
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) if (++zeros > 32) throw new RangeError('not a code');
    return zeros ? 2 ** zeros - 1 + this.u(zeros) : 0;
  }

  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -k / 2;
  }
}

/** The NAL's payload with the bytes taken out that keep it free of start codes. */
function rbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let n = 0;
  let zeros = 0;
  for (let i = 2; i < nal.length; i++) {
    const v = nal[i]!;
    if (zeros >= 2 && v === 3) {
      zeros = 0;
      continue;
    }
    zeros = v === 0 ? zeros + 1 : 0;
    out[n++] = v;
  }
  return out.subarray(0, n);
}

/** What the sequence parameter set says about colour and pixel shape; null when it says nothing or cannot be read. */
export function parseSpsVui(sps: Uint8Array): Vui | null {
  try {
    const r = new Bits(rbsp(sps));
    r.skip(4);                                   // sps_video_parameter_set_id
    const maxSubLayers = r.u(3);                 // sps_max_sub_layers_minus1
    r.skip(1);
    // profile_tier_level
    r.skip(96);
    const profilePresent: number[] = [];
    const levelPresent: number[] = [];
    for (let i = 0; i < maxSubLayers; i++) {
      profilePresent.push(r.u(1));
      levelPresent.push(r.u(1));
    }
    if (maxSubLayers > 0) r.skip(2 * (8 - maxSubLayers));
    for (let i = 0; i < maxSubLayers; i++) {
      if (profilePresent[i]) r.skip(88);
      if (levelPresent[i]) r.skip(8);
    }
    r.ue();                                      // sps_seq_parameter_set_id
    if (r.ue() === 3) r.skip(1);                 // chroma_format_idc, separate_colour_plane_flag
    r.ue();
    r.ue();                                      // width, height
    if (r.u(1)) for (let i = 0; i < 4; i++) r.ue();   // conformance window
    r.ue();
    r.ue();                                      // bit depths
    const pocBits = r.ue() + 4;
    const orderingPresent = r.u(1);
    for (let i = orderingPresent ? 0 : maxSubLayers; i <= maxSubLayers; i++) {
      r.ue();
      r.ue();
      r.ue();
    }
    for (let i = 0; i < 6; i++) r.ue();          // block sizes and transform depths
    if (r.u(1) && r.u(1)) {                      // scaling_list_enabled_flag, sps_scaling_list_data_present_flag
      for (let sizeId = 0; sizeId < 4; sizeId++) {
        for (let matrixId = 0; matrixId < 6; matrixId += sizeId === 3 ? 3 : 1) {
          if (!r.u(1)) {
            r.ue();
          } else {
            const coefficients = Math.min(64, 1 << (4 + (sizeId << 1)));
            if (sizeId > 1) r.se();
            for (let i = 0; i < coefficients; i++) r.se();
          }
        }
      }
    }
    r.skip(2);                                   // amp, sample adaptive offset
    if (r.u(1)) {                                // pcm
      r.skip(8);
      r.ue();
      r.ue();
      r.skip(1);
    }
    const sets = r.ue();                         // short-term reference picture sets
    const deltaPocs: number[] = [];
    for (let i = 0; i < sets; i++) {
      if (i !== 0 && r.u(1)) {
        r.skip(1);
        r.ue();
        let count = 0;
        for (let j = 0; j <= deltaPocs[i - 1]!; j++) {
          const used = r.u(1);
          if (used || r.u(1)) count++;
        }
        deltaPocs.push(count);
      } else {
        const negative = r.ue();
        const positive = r.ue();
        for (let j = 0; j < negative + positive; j++) {
          r.ue();
          r.skip(1);
        }
        deltaPocs.push(negative + positive);
      }
    }
    if (r.u(1)) {                                // long-term reference pictures
      const count = r.ue();
      for (let i = 0; i < count; i++) r.skip(pocBits + 1);
    }
    r.skip(2);                                   // temporal mvp, strong intra smoothing
    if (!r.u(1)) return null;                    // vui_parameters_present_flag

    const vui: Vui = { sar: null, fullRange: null, primaries: null, transfer: null, matrix: null };
    if (r.u(1)) {                                // aspect_ratio_info_present_flag
      const idc = r.u(8);
      if (idc === SAR_EXTENDED) vui.sar = [r.u(16), r.u(16)];
      else if (idc >= 1 && idc <= SAR_TABLE.length) vui.sar = SAR_TABLE[idc - 1]!;
    }
    if (r.u(1)) r.skip(1);                       // overscan
    if (r.u(1)) {                                // video_signal_type_present_flag
      r.skip(3);
      vui.fullRange = r.u(1) === 1;
      if (r.u(1)) {
        vui.primaries = r.u(8);
        vui.transfer = r.u(8);
        vui.matrix = r.u(8);
      }
    }
    return vui;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
