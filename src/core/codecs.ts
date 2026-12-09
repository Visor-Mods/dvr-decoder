/** WebCodecs codec definitions, quality presets, and runtime browser capability probing. */
import type { Colour } from './recording.ts';

export type Codec = 'h264' | 'h265' | 'av1';
export type Quality = 'high' | 'balanced' | 'small';

/** What the UI needs to know about a natively supported codec. */
export interface SupportedCodec {
  id: Codec;
  label: string;
  /** Exact WebCodecs codec string confirmed by VideoEncoder.isConfigSupported(). */
  codecString: string;
  bitrateMode: VideoEncoderBitrateMode;
  latencyMode: LatencyMode | undefined;
}

interface CodecSpec {
  id: Codec;
  label: string;
  /** Candidate WebCodecs strings in preference order (all Level 3.1+ for 480p60 and 576p50). */
  candidates: string[];
  /** Default target bitrates (kbit/s) for 480p60 / 576p50 analog DVR. */
  bitrates: Record<Quality, number>;
}

export const CODEC_SPECS: readonly CodecSpec[] = [
  {
    id: 'h264',
    label: 'H.264',
    candidates: ['avc1.64001f', 'avc1.4d001f', 'avc1.42001f'],
    bitrates: { high: 8000, balanced: 5000, small: 2500 },
  },
  {
    id: 'h265',
    label: 'H.265 (HEVC)',
    candidates: ['hvc1.1.6.L93.B0', 'hev1.1.6.L93.B0'],
    bitrates: { high: 6000, balanced: 3500, small: 1800 },
  },
  {
    id: 'av1',
    label: 'AV1',
    candidates: ['av01.0.04M.08', 'av01.0.05M.08'],
    bitrates: { high: 5000, balanced: 3000, small: 1500 },
  },
];

export function codecSpec(id: Codec): CodecSpec {
  return CODEC_SPECS.find((c) => c.id === id) ?? CODEC_SPECS[0]!;
}

/** Target bitrate in kbit/s for a codec + quality preset. */
export function presetBitrate(codec: Codec, quality: Quality): number {
  return codecSpec(codec).bitrates[quality];
}

/** Builds a VideoEncoderConfig for probing or encoding. */
export function encoderConfig(options: {
  codec: Codec;
  codecString: string;
  width: number;
  height: number;
  bitrateKbps: number;
  framerate: number;
  bitrateMode: VideoEncoderBitrateMode;
  latencyMode?: LatencyMode;
}): VideoEncoderConfig {
  const config: VideoEncoderConfig = {
    codec: options.codecString,
    width: options.width,
    height: options.height,
    bitrate: Math.round(options.bitrateKbps * 1000),
    framerate: options.framerate,
    bitrateMode: options.bitrateMode,
    hardwareAcceleration: 'no-preference',
  };
  if (options.latencyMode) config.latencyMode = options.latencyMode;
  if (options.codec === 'h264') config.avc = { format: 'avc' };
  if (options.codec === 'h265') (config as VideoEncoderConfig & { hevc?: { format: string } }).hevc = { format: 'hevc' };
  return config;
}

/** Probes which codecs this browser's VideoEncoder supports for 640x480@60 / 640x576@50. */
export async function probeCodecs(): Promise<SupportedCodec[]> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') return [];
  const supported: SupportedCodec[] = [];
  for (const spec of CODEC_SPECS) {
    let found: SupportedCodec | null = null;
    for (const codecString of spec.candidates) {
      for (const bitrateMode of ['variable', 'constant'] as VideoEncoderBitrateMode[]) {
        for (const latencyMode of ['quality', undefined] as (LatencyMode | undefined)[]) {
          try {
            const ntsc = await VideoEncoder.isConfigSupported(
              encoderConfig({
                codec: spec.id,
                codecString,
                width: 640,
                height: 480,
                bitrateKbps: spec.bitrates.balanced,
                framerate: 60,
                bitrateMode,
                latencyMode,
              }),
            );
            if (!ntsc.supported) continue;
            found = { id: spec.id, label: spec.label, codecString, bitrateMode, latencyMode };
            break;
          } catch {
            // Try the next candidate or option combination.
          }
        }
        if (found) break;
      }
      if (found) break;
    }
    if (found) supported.push(found);
  }
  return supported;
}

/** Maps ITU-T H.273 colour tags from the recording onto WebCodecs VideoColorSpaceInit. */
export function videoColorSpace(colour: Colour): VideoColorSpaceInit {
  const primaries: VideoColorPrimaries | null =
    colour.primaries === 1 ? 'bt709' : colour.primaries === 5 ? 'bt470bg' : colour.primaries === 6 ? 'smpte170m' : null;
  const transfer: VideoTransferCharacteristics | null =
    colour.transfer === 1 ? 'bt709' : colour.transfer === 6 ? 'smpte170m' : colour.transfer === 13 ? 'iec61966-2-1' : null;
  const matrix: VideoMatrixCoefficients | null =
    colour.matrix === 1 ? 'bt709' : colour.matrix === 5 ? 'bt470bg' : colour.matrix === 6 ? 'smpte170m' : null;
  return { primaries, transfer, matrix, fullRange: colour.range === 2 };
}
