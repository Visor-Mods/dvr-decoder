/** WebCodecs codec definitions, quality presets, and runtime browser capability probing. */
import type { Colour } from './recording.ts';

export type Codec = 'h264' | 'h265' | 'av1';
export type Quality = 'high' | 'balanced' | 'small';

/** A codec confirmed as supported by VideoEncoder.isConfigSupported(). */
export interface SupportedCodec {
  id: Codec;
  label: string;
  codecString: string;
  /** Default rate-control mode for uncapped encodes (prefers variable). */
  bitrateMode: VideoEncoderBitrateMode;
  /** Rate-control mode for size-capped encodes (prefers constant for tighter size targeting). */
  fitBitrateMode: VideoEncoderBitrateMode;
  latencyMode: LatencyMode | undefined;
}

interface CodecSpec {
  id: Codec;
  label: string;
  /** Candidate WebCodecs strings in preference order (all Level 3.0/3.1+ for 480p60 and 576p50). */
  candidates: string[];
  /** Default target bitrates (kbit/s) tuned for 480p60 / 576p50 noisy analog DVR. */
  bitrates: Record<Quality, number>;
}

const CODEC_SPECS: readonly CodecSpec[] = [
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
    // Slightly lower targets because WebCodecs AV1 VBR runs ~10–25% hot on noisy analog footage.
    bitrates: { high: 4500, balanced: 2500, small: 1200 },
  },
];

// NTSC probe geometry (640x480@60 = 18.43M px/s, matching PAL 640x576@50's pixel rate).
const PROBE_WIDTH = 640;
const PROBE_HEIGHT = 480;
const PROBE_FPS = 60;

const BITRATE_MODES: readonly VideoEncoderBitrateMode[] = ['variable', 'constant'];
const LATENCY_MODES: readonly (LatencyMode | undefined)[] = ['quality', undefined];

// ITU-T H.273 colour code tables mapped to WebCodecs enum strings.
const PRIMARIES_BY_CODE: Record<number, VideoColorPrimaries> = {
  1: 'bt709',
  5: 'bt470bg',
  6: 'smpte170m',
};
const TRANSFER_BY_CODE: Record<number, VideoTransferCharacteristics> = {
  1: 'bt709',
  6: 'smpte170m',
  13: 'iec61966-2-1',
};
const MATRIX_BY_CODE: Record<number, VideoMatrixCoefficients> = {
  1: 'bt709',
  5: 'bt470bg',
  6: 'smpte170m',
};
const H273_FULL_RANGE = 2;

function codecSpec(id: Codec): CodecSpec {
  return CODEC_SPECS.find((c) => c.id === id) ?? CODEC_SPECS[0]!;
}

/** Target bitrate in kbit/s for a codec and quality preset. */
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
    bitrate: Math.round(options.bitrateKbps * 1000), // kbit/s to bit/s
    framerate: options.framerate,
    bitrateMode: options.bitrateMode,
    hardwareAcceleration: 'no-preference',
  };
  if (options.latencyMode) config.latencyMode = options.latencyMode;
  if (options.codec === 'h264') config.avc = { format: 'avc' };
  if (options.codec === 'h265') {
    (config as VideoEncoderConfig & { hevc?: { format: string } }).hevc = { format: 'hevc' };
  }
  return config;
}

async function supportsMode(
  spec: CodecSpec,
  codecString: string,
  bitrateMode: VideoEncoderBitrateMode,
  latencyMode: LatencyMode | undefined,
): Promise<boolean> {
  const cfg = encoderConfig({
    codec: spec.id,
    codecString,
    width: PROBE_WIDTH,
    height: PROBE_HEIGHT,
    bitrateKbps: spec.bitrates.balanced,
    framerate: PROBE_FPS,
    bitrateMode,
    latencyMode,
  });
  try {
    const result = await VideoEncoder.isConfigSupported(cfg);
    return result.supported === true;
  } catch {
    return false;
  }
}

async function probeCodec(spec: CodecSpec): Promise<SupportedCodec | null> {
  for (const codecString of spec.candidates) {
    for (const bitrateMode of BITRATE_MODES) {
      for (const latencyMode of LATENCY_MODES) {
        if (!(await supportsMode(spec, codecString, bitrateMode, latencyMode))) continue;
        // Prefer CBR for size-capped encodes if supported (cuts AV1 overshoot dramatically).
        let fitBitrateMode = bitrateMode;
        if (bitrateMode !== 'constant' && (await supportsMode(spec, codecString, 'constant', latencyMode))) {
          fitBitrateMode = 'constant';
        }
        return { id: spec.id, label: spec.label, codecString, bitrateMode, fitBitrateMode, latencyMode };
      }
    }
  }
  return null;
}

/** Probes which codecs this browser's VideoEncoder supports at 640x480@60. */
export async function probeCodecs(): Promise<SupportedCodec[]> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') {
    return [];
  }
  const supported: SupportedCodec[] = [];
  for (const spec of CODEC_SPECS) {
    const found = await probeCodec(spec);
    if (found) supported.push(found);
  }
  return supported;
}

/** Maps ITU-T H.273 colour tags from the recording onto WebCodecs VideoColorSpaceInit. */
export function videoColorSpace(colour: Colour): VideoColorSpaceInit {
  const primaries = colour.primaries !== null ? PRIMARIES_BY_CODE[colour.primaries] ?? null : null;
  const transfer = colour.transfer !== null ? TRANSFER_BY_CODE[colour.transfer] ?? null : null;
  const matrix = colour.matrix !== null ? MATRIX_BY_CODE[colour.matrix] ?? null : null;
  return { primaries, transfer, matrix, fullRange: colour.range === H273_FULL_RANGE };
}
