/** Size-limit bitrate budgeting for the encoder. */

/** Lowest bitrate worth asking an encoder for (kbit/s). */
export const LOWEST_BITRATE = 20;

// Conservative upper bound on MP4 container overhead: fixed ftyp/moov boxes plus per-frame sample tables.
const MP4_HEADER_OVERHEAD_BYTES = 4096;
const MP4_BYTES_PER_FRAME = 16;

// 6% headroom under the cap so 2-pass libx264 reliably lands under the limit on pass 2 without retrying
// (preferring a slight undershoot over a 3rd encode pass).
const TARGET_HEADROOM = 0.94;
// Extra 7% cut beyond proportional overshoot if a retry is ever needed.
const RETRY_MARGIN = 0.93;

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
