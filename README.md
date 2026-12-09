# Visor Decoder

Converts unprocessed analog DVR recordings from Visor goggles (`VISR_0001_UNPROCESSED.mp4`) to de-interlaced 480p60 (NTSC) or 576p50 (PAL) MP4 video.

- **Web app:** drop recordings onto the page and save the converted videos. Deinterlacing runs locally via `ffmpeg.wasm` and encoding runs natively via WebCodecs (`VideoEncoder`), so nothing is uploaded.
- **Command line:** `python/dvr_deinterlace.py` runs the same conversion using your local `ffmpeg`, with additional interlaced, weave, and `mcdeint` modes.

## Why recordings need this

The goggles record one field per frame: 640×240 for NTSC (59.94 fps) or 640×288 for PAL (50 fps). Recording individual fields is cheap for the goggles to encode and still playable as-is, but the video is half-height and alternating fields are vertically offset by half a scanline.

Rebuilding full-height frames means knowing whether each recorded frame holds the upper or lower lines, and the raw video stream doesn't carry that information. Because the recorder repeats a frame across short signal dropouts and skips longer gaps, assuming fields simply alternate breaks down after the first hiccup.

To handle this cleanly, the recorder embeds a **field mark** with each frame as an HEVC SEI `user_data_unregistered` (type 5) message, which normal video decoders ignore. Its payload is the UUID `a896e984-e1f1-d6e5-9b9c-78c1a76d69af` followed by 19 ASCII characters:

| Characters | Meaning |
|---|---|
| `1` | Format version |
| `0`, `1`, or `x` | Field lines stored in this frame: `0` = upper field (even lines `2r`), `1` = lower field (odd lines `2r+1`), `x` = not a single field |
| `n`, `r`, or `b` | Frame kind: `n` = normal decoded field, `r` = repeated previous frame, `b` = black frame |
| 8 hex digits | Decoder field counter |
| 8 hex digits | Decoder epoch (field numbers increment by 1 within an epoch; any other step marks a cut) |

Using these marks, the decoder plans what goes into each output field slot: keep the frame as recorded, shift it by half a line (when a repeated frame lands on the opposite parity), output black, or insert a shifted extra field when a cut leaves two same-parity fields side by side. Older recordings made before field marks existed fall back to estimating the starting field order from the image itself, which stays accurate only until the first repeated or dropped frame.

## Web app

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # builds the static site into dist/
npm run preview    # serves dist/ locally
```

The web app outputs progressive deinterlaced video (`bwdif`, 59.94 fps for NTSC / 50 fps for PAL) encoded with your browser's native WebCodecs `VideoEncoder`.

| Setting | Options |
|---|---|
| Codec | Automatically populated with codecs supported natively by your browser: **H.264**, **H.265 (HEVC)** (when hardware HEVC encode is available), and **AV1** |
| Quality | Target VBR preset: **High**, **Balanced** (default), or **Small** — target bitrate scales automatically per codec |
| Bitrate (Mbps) | Optional custom target bitrate; overrides Quality when filled in |
| Max file size (MB) | Optional file size cap (useful for upload limits); leave empty for no limit |

When a max file size is set, the bitrate is capped to fit under the limit (if the chosen preset or custom bitrate would exceed it). If VBR still nudges over the cap, the encoder automatically retries at a slightly lower bitrate. Megabytes are decimal here (`1 MB = 1,000,000 bytes`), the stricter of the two conventions.

`VISR_0001_UNPROCESSED.mp4` saves as `VISR_0001.mp4`; any other filename gets `_PROCESSED` appended before `.mp4`.

### Hosting

`dist/` is a self-contained static site bundling the single-threaded `@ffmpeg/core` build (about 10 MB over the wire). Nothing is fetched from external hosts, and no special cross-origin headers are required — it runs at full speed on plain static hosts like GitHub Pages, Cloudflare Pages, and Netlify.

### How it works

Each recording runs in its own Web Worker:

1. TypeScript (`src/core`) reads the MP4 index and SEI field marks, then builds the output field plan.
2. Single-threaded `ffmpeg.wasm` (`@ffmpeg/core`) decodes HEVC field batches and runs FFmpeg's `bwdif` filter in small overlapping chunks (1-frame overlap on each side makes chunked `bwdif` bit-identical to full-stream `bwdif`).
3. The browser's native WebCodecs `VideoEncoder` encodes the progressive YUV420p `VideoFrame`s to H.264, H.265, or AV1 with async backpressure.
4. A pure TypeScript MP4 muxer (`src/core/mux.ts`) wraps the encoded chunks into a faststart MP4 (`moov` before `mdat`) with exact frame timestamps, pixel aspect ratio (`pasp`), and color metadata (`colr`).

Because `ffmpeg.wasm` 0.12.10 hits `"memory access out of bounds"` on its 165th invocation in a single instance, the worker spins up fresh decoder and deinterlacer instances every 64 runs from the already-compiled WebAssembly module.

## Python CLI

```bash
python3 python/dvr_deinterlace.py IN.MP4 OUT.mp4 [--mode deint|mcdeint|interlaced|weave] [--codec h264|hevc] [--crf N]
python3 python/dvr_deinterlace.py IN.MP4 --marks      # print field-mark stats without converting
python3 python/dvr_deinterlace.py --selftest
```

Only needs `ffmpeg` and `ffprobe` on your `PATH` (standard library only, no pip packages). It serves as the reference implementation for field-mark parsing and weaving, and also supports `--mode interlaced`, `--mode weave`, `--mode mcdeint`, and lossless `--crf 0`.

## Tests

```bash
npm test                                                         # unit tests, no external dependencies
VISOR_SAMPLES=a.MP4:b.MP4 npm run test:native                    # requires ffmpeg, ffprobe, python3
npm run build && VISOR_SAMPLES=a.MP4:b.MP4 npm run test:browser  # also requires Chromium
```

- `test` runs the unit test suite, covering all of the Python script's self-test cases, the TypeScript MP4 muxer, and codec preset logic.
- `test:native` runs the TypeScript core and Python script on real recordings and verifies that the field-mark report, woven frames (byte-for-byte), and FFmpeg flags match, plus a lossless frame-by-frame output comparison on the first sample.
- `test:browser` runs the built site in headless Chromium, verifying every browser-supported WebCodecs codec against `ffprobe` geometry and clean FFmpeg decoding, plus size limits, custom bitrates, and invalid-file errors.

Lossless native test outputs get large (about 10 MB per second of recording). If `/tmp` is mounted in RAM, point `TMPDIR` at a short path on disk (Chromium creates a Unix socket inside it).

## License

The code in this repository (both the web app and the Python script) is MIT-licensed; see `LICENSE`.

The built site also bundles `@ffmpeg/core` 0.12.10, which is not part of this repository's source. It contains FFmpeg licensed under **GPL-2.0-or-later**. Anyone hosting the built site distributes that binary and is responsible for complying with the GPL; its source is at https://github.com/ffmpegwasm/ffmpeg.wasm.
