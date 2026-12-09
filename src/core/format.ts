/** Shared display formatting helpers for sizes, bitrates, and durations. */

/** Decimal megabyte (1,000,000 bytes), matching upload-limit conventions. */
export const BYTES_PER_MB = 1_000_000;

/** Formats a byte count for display (e.g. "9.3 MB", "186 MB"). */
export function formatMegabytes(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  const formatted = mb >= 100 ? mb.toFixed(0) : mb.toFixed(1);
  return `${formatted} MB`;
}

/** Formats a user-supplied byte limit without rounding away small values (e.g. "0.01 MB", "10 MB"). */
export function formatLimitMegabytes(bytes: number): string {
  const mb = Number((bytes / BYTES_PER_MB).toFixed(2));
  return `${mb} MB`;
}

/** Formats a duration in seconds as M:SS. */
export function formatClock(seconds: number): string {
  const totalSeconds = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = String(totalSeconds % 60).padStart(2, '0');
  return `${minutes}:${remainder}`;
}
