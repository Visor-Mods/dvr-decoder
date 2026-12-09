/** What a size limit asks of the encoder. */

/** The lowest bitrate worth asking the encoder for, kbit/s. */
export const LOWEST_BITRATE = 20;

/** Bytes of an MP4 with `frames` pictures besides the pictures themselves: its tables. An estimate on the high side. */
export function containerBytes(frames: number): number {
  return 4096 + 16 * frames;
}

/**
 * The average bitrate in kbit/s at which `frames` pictures lasting `seconds` fill a file of `bytes`. A little under
 * it, because an encoder only comes close to the bitrate it is asked for. Null when the size leaves no room for video.
 */
export function fitBitrate(bytes: number, frames: number, seconds: number): number | null {
  if (!(seconds > 0)) return null;
  const kbps = Math.floor(((bytes - containerBytes(frames)) * 8 * 0.97) / seconds / 1000);
  return kbps >= LOWEST_BITRATE ? kbps : null;
}

/** The bitrate to try after `bitrate` made a file of `size` bytes where `limit` are allowed. */
export function lowerBitrate(bitrate: number, size: number, limit: number): number {
  return Math.max(1, Math.min(bitrate - 1, Math.floor(((bitrate * limit) / size) * 0.98)));
}
