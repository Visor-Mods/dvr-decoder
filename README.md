# Visor DVR Decoder

Converts unprocessed analog DVR recordings from Visor goggles (`VISR_0001_UNPROCESSED.mp4`) to de-interlaced 480p60 (NTSC) or 576p50 (PAL) MP4 video.

- **Web app:** drop recordings onto the page and save the converted videos. Everything runs locally in your browser via `ffmpeg.wasm`, so nothing is uploaded.
- **Command line:** `python/dvr_deinterlace.py` runs the same conversion using your local `ffmpeg`, with additional interlaced, weave, `mcdeint`, and HEVC modes.

## Why recordings need this

The goggles record one field per frame: 640×240 for NTSC (59.94 fps) or 640×288 for PAL (50 fps). Recording individual fields is cheap for the goggles to encode and still playable as-is, but the video is half-height and alternating fields are vertically offset by half a scanline.

Rebuilding full-height frames means knowing whether each recorded frame holds the upper or lower lines, and the raw video stream doesn't carry that information. Because the recorder repeats a frame across short signal dropouts and skips longer gaps, assuming fields simply alternate breaks down after the first hiccup.

To handle this cleanly, the recorder embeds a **field mark** with each frame as an HEVC SEI `user_data_unregistered` (type 5) message, which normal video decoders ignore. Its payload is the UUID `a896e984-e1f1-d6e5-9b9c-78c1a76d69af` followed by 19 ASCII characters:

| Characters | Meaning |
|---|---|
| `1` | Format version |
| `0`, `1`, or `x` | Field lines stored in this frame: `0` = upper field (even lines `2r`), `1` = lower field (odd lines `2r+1`), `x` = not a single field |
| `n`, `r`, `b`, or `i` | Frame kind: `n` = normal decoded field, `r` = repeated previous frame, `b` = black frame, `i` = leading notice card (omitted from output) |
| 8 hex digits | Decoder field counter |
| 8 hex digits | Decoder epoch (field numbers increment by 1 within an epoch; any other step marks a cut) |

Using these marks, the decoder omits any leading notice card pictures (while still decoding the card so the first footage picture decodes cleanly), keeps normal fields as recorded, shifts a repeated frame by half a line when it lands on the opposite parity, or outputs black.

When a cut leaves two fields of the same parity side by side, the decoder inserts a shifted copy between them. The parity can also flip while the field counter keeps counting. To confirm a flip, the decoder checks that the mismatched field and the next four fields alternate and each lasts one field period. It then inserts one field so the rest stay sharp. A lone mismatch only gets shifted.

Older recordings made before field marks existed fall back to estimating the starting field order from the image itself, which stays accurate only until the first repeated or dropped frame.

## Web app

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # builds the static site into dist/
npm run preview    # serves dist/ locally
```

The web app outputs progressive deinterlaced H.264 MP4 video (`bwdif` + `libx264`, 59.94 fps for NTSC / 50 fps for PAL).

| Setting | Options |
|---|---|
| Quality | **High** (CRF 16, default), **Balanced** (CRF 20), **Medium** (CRF 24), **Small** (CRF 28), or **Lossless** (CRF 0) |
| Bitrate | **Automatic** (default, uses Quality) or a target bitrate from **1 Mbps** to **20 Mbps** |
| Max file size | **No limit** (default) or an upload-friendly cap (**10 MB** to **500 MB**) |

When a max file size is set, x264 runs two passes: Pass 1 measures the natural size and gathers complexity stats across the whole recording, and Pass 2 allocates bits cleanly across both clean footage and noisy analog static so the output lands comfortably under the cap (preferring a slight undershoot over retrying). Megabytes are decimal here (`1 MB = 1,000,000 bytes`), the stricter of the two conventions.

`VISR_0001_UNPROCESSED.mp4` saves as `VISR_0001.mp4`; any other filename gets `_PROCESSED` appended before `.mp4`.

The converted video keeps the recording's date: the creation time from the recording's MP4 header is written into the output's header (shown as "Media created" in Windows Explorer and used by photo libraries and video editors). When the header holds no date, because the goggles' clock was not set or the recording predates dated headers, the date of the dropped file is used instead. The date the saved file shows in a file manager is still the moment it was saved; a web page cannot set that.

### Hosting

`dist/` is a self-contained static site bundling both `@ffmpeg/core` (single-threaded) and `@ffmpeg/core-mt` (multi-threaded) — about 10 MB over the wire for whichever build the browser loads. Nothing is fetched from external hosts.

For multi-threaded encoding (`SharedArrayBuffer`), serve the site with:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`public/_headers` includes these headers automatically for Cloudflare Pages and Netlify. On plain static hosts without custom headers (such as GitHub Pages), the app automatically falls back to single-threaded `@ffmpeg/core` and shows a notice.

### How it works

Each recording runs in its own Web Worker with two `ffmpeg.wasm` instances:

1. TypeScript (`src/core`) reads the MP4 index and SEI field marks, then builds the output field plan.
2. One `ffmpeg.wasm` instance (`@ffmpeg/core-mt` when cross-origin isolated, otherwise `@ffmpeg/core`) runs `bwdif` + `libx264` for the whole job, pulling woven frames on demand from an Emscripten virtual device.
3. Whenever the encoder pulls a frame not yet buffered, a single-threaded `@ffmpeg/core` decoder instance decodes the next GOP batch of raw HEVC fields.

Because `ffmpeg.wasm` 0.12.10 hits `"memory access out of bounds"` on its 165th invocation in a single instance, the worker spins up a fresh decoder instance every 64 batches from the already-compiled WebAssembly module.

The recording is read from disk a few megabytes at a time, and the encoder writes the converted video straight to a file in the browser's [origin-private file system](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system), so neither has to fit in memory: long recordings (1 GB and up, whose videos can pass 2 GB at High quality) need only enough free disk space for the converted video. Saving hands that file to the browser's download. The file is deleted when you remove the recording from the list, or on your next visit if the tab was closed. Private windows allow much less storage (about 2 GB in Chromium). Browsers without this file system, and pages not served over HTTPS or from localhost, keep the video in memory, where Chrome can't hold more than 2 GB.

## Python CLI

```bash
python3 python/dvr_deinterlace.py IN.MP4 OUT.mp4 [--mode deint|mcdeint|interlaced|weave] [--codec h264|hevc] [--crf N]
python3 python/dvr_deinterlace.py IN.MP4 --marks      # print field-mark stats without converting
python3 python/dvr_deinterlace.py --selftest
```

The output gets the recording's date both in its MP4 header and as its file modification time.

Only needs `ffmpeg` and `ffprobe` on your `PATH` (standard library only, no pip packages). It serves as the reference implementation for field-mark parsing and weaving, and also supports `--mode interlaced`, `--mode weave`, `--mode mcdeint`, `--codec hevc`, and lossless `--crf 0`.

## Tests

```bash
npm test                                                         # unit tests, no external dependencies
VISOR_SAMPLES=a.MP4:b.MP4 npm run test:native                    # requires ffmpeg, ffprobe, python3
npm run build && VISOR_SAMPLES=a.MP4:b.MP4 npm run test:browser  # also requires Chromium
```

- `test` runs the unit test suite, covering all of the Python script's self-test cases, bitrate budgeting, and encoder arguments.
- `test:native` runs the TypeScript core and Python script on real recordings and verifies that the field-mark report, woven frames (byte-for-byte), and FFmpeg flags match, plus a lossless frame-by-frame output comparison on the first sample.
- `test:browser` runs the built site in headless Chromium, verifying lossless output frame-for-frame against the Python reference, multi-threaded and single-threaded operation, two-pass size limits, custom bitrates, live re-encode controls, and invalid-file errors.

Lossless native and browser test outputs get large (about 10 MB per second of recording). If `/tmp` is mounted in RAM, point `TMPDIR` at a short path on disk (Chromium creates a Unix socket inside it).

## License

The code in this repository (both the web app and the Python script) is MIT-licensed; see `LICENSE`.

The built site also bundles `@ffmpeg/core` and `@ffmpeg/core-mt` 0.12.10, which are not part of this repository's source. They contain FFmpeg and x264 licensed under **GPL-2.0-or-later**. Anyone hosting the built site distributes those binaries and is responsible for complying with the GPL; their source is at https://github.com/ffmpegwasm/ffmpeg.wasm.
