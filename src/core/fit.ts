/** Size-limit bitrate budgeting for the encoder. */

/** Lowest bitrate worth asking an encoder for (kbit/s). */
export const LOWEST_BITRATE = 20;

// Conservative upper bound on MP4 container overhead: fixed ftyp/moov boxes plus per-frame sample tables.
const MP4_HEADER_OVERHEAD_BYTES = 4096;
const MP4_BYTES_PER_FRAME = 16;

// Margin under the cap because single-pass WebCodecs encoders overshoot by ~4–16% on noisy analog DVR;
// 15% headroom prefers a slight undershoot on pass 1 over having to re-encode.
const TARGET_HEADROOM = 0.85;
// Extra 12% cut beyond the proportional overshoot on retries so a second pass lands cleanly under the cap.
const RETRY_MARGIN = 0.88;

const BITS_PER_BYTE = 8;
const BITS_PER_KILOBIT = 1000;

/** Estimated MP4 table overhead in bytes for `frames` video frames (intentionally high). */
export function containerBytes(frames: number): number {
  return MP4_HEADER_OVERHEAD_BYTES + MP4_BYTES_PER_FRAME * frames;
}

/**
 * Average video bitrate in kbit/s to fit `frames` frames lasting `seconds` inside `bytes`.
 * Returns null if the size cap leaves too little room for video.
 */
export function fitBitrate(bytes: number, frames: number, seconds: number): number | null {
  if (!(seconds > 0)) return null;
  const payloadBytes = bytes - containerBytes(frames);
  const payloadBits = payloadBytes * BITS_PER_BYTE;
  const kbps = Math.floor((payloadBits * TARGET_HEADROOM) / seconds / BITS_PER_KILOBIT);
  if (kbps < LOWEST_BITRATE) return null;
  return kbps;
}

/** Next lower bitrate (kbit/s) to try after `bitrate` produced `size` bytes against a `limit` byte cap. */
export function lowerBitrate(bitrate: number, size: number, limit: number): number {
  const scaled = Math.floor(((bitrate * limit) / size) * RETRY_MARGIN);
  return Math.max(1, Math.min(bitrate - 1, scaled));
}
