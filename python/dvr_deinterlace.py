#!/usr/bin/env python3
"""Make a full-height video from an analog DVR recording. Host tool; nothing here talks to a device.

  python3 dvr_deinterlace.py IN.MP4 OUT.mp4 [--mode deint|mcdeint|interlaced|weave] [--codec h264|hevc] [--crf N] [--noprogress]
  python3 dvr_deinterlace.py IN.MP4 --marks      list what the file says about its pictures, convert nothing
  python3 dvr_deinterlace.py --selftest

The goggles record one picture per field (640 x 240 NTSC, 640 x 288 PAL), each with that field's own lines, as
VISR_<number>_UNPROCESSED.mp4: cheap to encode there and playable as it is, though twice too wide in a player
that ignores the shape the file declares (the goggles' own does). This puts the fields back on their lines:

  deint       one full picture per field, deinterlaced with ffmpeg's bwdif                 (59.94 / 50 per second)
  mcdeint     the same with ffmpeg's yadif + mcdeint (motion-compensated, slow)
  interlaced  two fields per frame, coded and flagged as interlaced H.264                  (29.97 / 25 per second)
  weave       one picture per field: that field and the one before it, not deinterlaced    (59.94 / 50 per second)

Which lines a picture holds, and whether it is a new field, a repeated picture or a black one, is read from
the mark the recorder writes with every picture (plugins/analog-video/src/dvr/g3_dvr_fieldmark.h). Each
picture takes one field period, or as many as it lasts for a held sample. When a cut or a lasting parity
flip puts two fields of the same parity together, a shifted copy fills the extra period between them.

A recording may begin with a notice: one second of a card of text that says the file needs this processing
(plugins/analog-video/src/dvr/g3_dvr_notice.h). Its pictures are marked as the notice and are left out, so the
output begins with the first field.

A recording without marks (made before the recorder wrote them) is converted by finding, from the pictures,
which way round its fields alternate. That is right only while nothing was repeated or cut out.

The output is dated like the recording: the date in the recording's header (else the date of the file) goes
into the output's header, and the output file gets it as its date of modification.

Needs ffmpeg and ffprobe on the PATH. Standard library only.
"""
import argparse
import json
import os
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import datetime

UUID = bytes.fromhex("a896e984e1f1d6e59b9c78c1a76d69af")
UPPER, LOWER, NOLINES = 0, 1, 2
FIELD, REPEAT, BLACK, NOTICE = "n", "r", "b", "i"

# HEVC NAL and Visor field-mark SEI layout constants (ITU-T H.265 Table 7-1 / Annex D).
NAL_VCL_LIMIT = 32
NAL_PREFIX_SEI = 39
FIRST_SLICE_FLAG = 0x80
SEI_USER_DATA_UNREGISTERED = 5
MARK_HEADER_BYTES = 4
MARK_UUID_BYTES = 16
MARK_TEXT_BYTES = 19
MARK_PAYLOAD_BYTES = MARK_UUID_BYTES + MARK_TEXT_BYTES  # 35
MARK_MIN_NAL_BYTES = MARK_HEADER_BYTES + MARK_PAYLOAD_BYTES  # 39
MARK_TEXT_OFFSET = MARK_HEADER_BYTES + MARK_UUID_BYTES  # 20

# Decoder field-counter bit flags and wraparound mask.
UNKNOWN_FIELD_BIT = 0x80000000  # bit 31 marks an unknown/unreliable decoder field counter
UINT32_MASK = 0xFFFFFFFF

# ITU-R BT.601 limited-range black (Y = 16, neutral Cb/Cr = 128).
LIMITED_RANGE_BLACK_Y = 16
NEUTRAL_CHROMA = 128

NTSC_FIELD_HEIGHT = 240
PAL_FIELD_HEIGHT = 288

# The recorder's own test: a clock reading earlier than the start of 2020 was never set, and is no date.
CLOCK_SET_AFTER = 1577836800

# Subsampling window for unmarked field-order estimation (skip noisy analog overscan borders).
DEFAULT_PARITY_PAIRS = 160
VERTICAL_OVERSCAN_ROWS = 8
PARITY_ROW_STRIDE = 3
PARITY_COL_STRIDE = 9


class Mark:
    __slots__ = ("lines", "kind", "field", "epoch")

    def __init__(self, lines, kind, field, epoch):
        self.lines = lines
        self.kind = kind
        self.field = field
        self.epoch = epoch

    def __repr__(self):
        return f"{'01x'[self.lines]}{self.kind}{self.field:08x}/{self.epoch:x}"


def parse_mark(nal):
    """The mark in one NAL (without start code), or None."""
    if len(nal) < MARK_MIN_NAL_BYTES:
        return None
    nal_type = (nal[0] >> 1) & 63
    if nal_type != NAL_PREFIX_SEI:
        return None
    if nal[2] != SEI_USER_DATA_UNREGISTERED or nal[3] != MARK_PAYLOAD_BYTES:
        return None
    if nal[MARK_HEADER_BYTES:MARK_TEXT_OFFSET] != UUID:
        return None

    text = nal[MARK_TEXT_OFFSET : MARK_TEXT_OFFSET + MARK_TEXT_BYTES]
    if text[0:1] != b"1":
        return None
    try:
        field = int(text[3:11], 16)
        epoch = int(text[11:19], 16)
    except ValueError:
        return None

    lines = {b"0": UPPER, b"1": LOWER}.get(text[1:2], NOLINES)
    kind = {b"r": REPEAT, b"b": BLACK, b"i": NOTICE}.get(text[2:3], FIELD)
    return Mark(lines, kind, field, epoch)


def marks_of(stream):
    """One entry per picture of an Annex-B HEVC stream: its mark or None."""
    out = []
    pending = None
    pos = stream.find(b"\x00\x00\x01")
    n = len(stream)
    while pos >= 0:
        start = pos + 3
        nxt = stream.find(b"\x00\x00\x01", start)
        end = n if nxt < 0 else nxt
        if start + 3 <= end:
            kind = (stream[start] >> 1) & 63
            if kind == NAL_PREFIX_SEI:
                mark = parse_mark(stream[start:end].rstrip(b"\x00"))
                if mark is not None:
                    pending = mark
            elif kind < NAL_VCL_LIMIT and (stream[start + 2] & FIRST_SLICE_FLAG):
                # First slice of a picture.
                out.append(pending)
                pending = None
        pos = nxt
    return out


def is_consecutive_field(prev, cur):
    return cur.epoch == prev.epoch and cur.field == ((prev.field + 1) & UINT32_MASK)


def is_field_jump(prev, cur):
    if prev is None:
        return False
    if (cur.field | prev.field) & UNKNOWN_FIELD_BIT:
        return True
    return not is_consecutive_field(prev, cur)


def parity_settled(marks, spans, i):
    """Confirm the new parity with four more fields. A held picture can restore parity on its own."""
    end = i + 4
    if end >= len(marks):
        return False
    expected = marks[i].lines
    for j in range(i, end + 1):
        mark = marks[j]
        if spans[j] != 1 or mark is None or mark.kind != FIELD or mark.lines != expected:
            return False
        expected ^= 1
    return True


def plan_slots(marks, spans, first_guess=None):
    """What goes into each field period of the output.

    marks: per picture its Mark or None; spans: how many field periods each picture lasts in the file.
    Returns (order, slots, counts): order = parity of the first slot, slots = list of
    (picture index, parity wanted, make) where make is 'as-is', 'shift' (the picture's lines moved half a line
    to the other parity), 'black', or 'insert' (a shifted copy put in as an extra period).
    A picture of the notice gets no slot, however long it lasts: it is not footage."""
    slots = []
    counts = {"as-is": 0, "shift": 0, "black": 0, "insert": 0, "unmarked": 0, "held": 0, "notice": 0}
    want = None
    last = None
    guess = first_guess

    def put(index, make, parity_of_picture):
        nonlocal want
        if want is None:
            want = parity_of_picture if parity_of_picture in (UPPER, LOWER) else UPPER
        if make == "as-is" and parity_of_picture in (UPPER, LOWER) and parity_of_picture != want:
            make = "shift"
        slots.append((index, want, make))
        counts[make] += 1
        want ^= 1

    for i, (mark, span) in enumerate(zip(marks, spans)):
        if mark is not None and mark.kind == NOTICE:
            counts["notice"] += 1
            continue
        if mark is None:
            counts["unmarked"] += 1
            if guess is not None:
                # No marks at all: assume fields alternate from the guess.
                parity = guess
                guess ^= 1
            else:
                # One lost mark: take the picture as it comes.
                parity = NOLINES
            put(i, "as-is", parity)
        elif mark.kind == BLACK:
            put(i, "black", NOLINES)
        elif mark.kind == REPEAT:
            put(i, "as-is", mark.lines)  # shifted automatically when parity doesn't match
        else:
            parity_collision = want is not None and mark.lines in (UPPER, LOWER) and mark.lines != want
            # A lasting flip can blur every subsequent field even when the counter keeps counting.
            if parity_collision and (is_field_jump(last, mark) or parity_settled(marks, spans, i)):
                slots.append((i, want, "insert"))
                counts["insert"] += 1
                want ^= 1
            put(i, "as-is", mark.lines)
            last = mark

        held_parity = mark.lines if mark is not None else NOLINES
        for _ in range(span - 1):
            counts["held"] += 1
            put(i, "as-is", held_parity)

    order = slots[0][1] if slots else UPPER
    return order, slots, counts


class Fields:
    """Field pictures as bytes (NV12), and the three things done to them."""

    def __init__(self, width, height):
        self.w = width
        self.h = height
        self.ch = height // 2
        self.ysize = width * height
        self.csize = width * self.ch
        self.black = bytes([LIMITED_RANGE_BLACK_Y]) * self.ysize + bytes([NEUTRAL_CHROMA]) * self.csize
        self._fe = {}

    def _mean(self, a, b):
        # SWAR per-byte rounding average (a + b + 1) >> 1, matching g3_dvr_weave.h:
        # (x | y) - (((x ^ y) & 0xfe..fe) >> 1) averages every byte in one bigint op.
        n = len(a)
        if n not in self._fe:
            self._fe[n] = int.from_bytes(b"\xfe" * n, "little")
        fe = self._fe[n]
        x = int.from_bytes(a, "little")
        y = int.from_bytes(b, "little")
        avg = (x | y) - (((x ^ y) & fe) >> 1)
        return avg.to_bytes(n, "little")

    def _shift_plane(self, plane, to):
        w = self.w
        if to == LOWER:
            # Half a line down: mean of each line and the one below it; keep the last line.
            return self._mean(plane[:-w], plane[w:]) + plane[-w:]
        # Half a line up: keep the first line; mean of each remaining line and the one above it.
        return plane[:w] + self._mean(plane[:-w], plane[w:])

    def shift(self, picture, to):
        """The picture's lines moved half a line, onto the lines of parity `to`."""
        luma = self._shift_plane(picture[: self.ysize], to)
        chroma = self._shift_plane(picture[self.ysize :], to)
        return luma + chroma

    def weave(self, upper, lower):
        """A frame of twice the height: `upper` on the even lines, `lower` on the odd ones (luma and chroma)."""
        w = self.w
        out = bytearray(2 * (self.ysize + self.csize))
        view = memoryview(out)
        planes = ((0, 0, self.h), (self.ysize, 2 * self.ysize, self.ch))
        for src_at, dst_at, rows in planes:
            for r in range(rows):
                s = src_at + r * w
                d = dst_at + 2 * r * w
                view[d : d + w] = upper[s : s + w]
                view[d + w : d + 2 * w] = lower[s : s + w]
        return out


def run_json(cmd):
    return json.loads(subprocess.run(cmd, check=True, capture_output=True).stdout)


def probe(path):
    entries = (
        "stream=codec_name,width,height,time_base,sample_aspect_ratio,"
        "color_range,color_space,color_primaries,color_transfer:stream_tags=creation_time"
    )
    info = run_json(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "json", path]
    )["streams"][0]
    rows = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts", "-of", "csv=p=0", path],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    pts = [int(x.strip(",")) for x in rows if x.strip(",").lstrip("-").isdigit()]
    return info, pts


def recorded_at(info, path):
    """When the recording was made, in seconds since 1970: the date in its header, else the date of the file.
    None when neither holds one (the goggles' clock was not set)."""
    tag = info.get("tags", {}).get("creation_time")
    stamps = []
    if tag:
        try:
            stamps.append(datetime.fromisoformat(tag.replace("Z", "+00:00")).timestamp())
        except ValueError:
            pass
    try:
        stamps.append(os.path.getmtime(path))
    except OSError:
        pass
    return next((s for s in stamps if s > CLOCK_SET_AFTER), None)


def spans_of(pts):
    """Field periods each picture lasts: the smallest step between two pictures is one period."""
    if len(pts) < 2:
        return [1] * len(pts), 1
    steps = [b - a for a, b in zip(pts, pts[1:])]
    tick = min(s for s in steps if s > 0)
    spans = [max(1, round(s / tick)) for s in steps]
    spans.append(1)
    return spans, tick


def guess_first_parity(path, fields, pairs=DEFAULT_PARITY_PAIRS):
    """For a file without marks: is its first picture the upper field? Weave pairs both ways, take the smoother."""
    size = fields.ysize + fields.csize
    dec = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough",
            "-frames:v", str(pairs + 1), "-f", "rawvideo", "-pix_fmt", "nv12", "-",
        ],
        stdout=subprocess.PIPE,
    )
    w = fields.w
    h = fields.h
    votes = 0
    prev = None
    index = 0
    margin_x = w // 8
    cols = range(margin_x, w - margin_x, PARITY_COL_STRIDE)

    while True:
        cur = dec.stdout.read(size)
        if len(cur) < size:
            break
        if prev is not None:
            # prev_even_diff: earlier picture on even lines; prev_odd_diff: earlier picture on odd lines.
            prev_even_diff = 0
            prev_odd_diff = 0
            for r in range(VERTICAL_OVERSCAN_ROWS, h - VERTICAL_OVERSCAN_ROWS, PARITY_ROW_STRIDE):
                r0 = r * w
                r1 = (r + 1) * w
                for x in cols:
                    prev_even_diff += abs(prev[r0 + x] - cur[r0 + x]) + abs(cur[r0 + x] - prev[r1 + x])
                    prev_odd_diff += abs(cur[r0 + x] - prev[r0 + x]) + abs(prev[r0 + x] - cur[r1 + x])
            prev_is_upper = prev_even_diff < prev_odd_diff
            first_upper = prev_is_upper == ((index - 1) % 2 == 0)
            votes += 1 if first_upper else -1
        prev = cur
        index += 1

    dec.stdout.close()
    dec.wait()
    parity = UPPER if votes >= 0 else LOWER
    return parity, votes, index - 1


def read_marks(path):
    cmd = [
        "ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0",
        "-c", "copy", "-bsf:v", "hevc_mp4toannexb", "-f", "hevc", "-",
    ]
    stream = subprocess.run(cmd, check=True, capture_output=True).stdout
    return marks_of(stream)


def describe(marks, spans, counts, order):
    kinds = {FIELD: 0, REPEAT: 0, BLACK: 0, NOTICE: 0}
    lines = [0, 0, 0]
    jumps = 0
    marked = 0
    last = None
    for m in marks:
        if m is None:
            continue
        marked += 1
        kinds[m.kind] += 1
        if m.kind != FIELD:
            continue
        lines[m.lines] += 1
        if last is not None and not is_consecutive_field(last, m):
            jumps += 1
        last = m

    held = sum(s - 1 for m, s in zip(marks, spans) if m is None or m.kind != NOTICE)
    first_field = "upper" if order == UPPER else "lower"
    return (
        f"{len(marks)} pictures, {marked} marked: {kinds[FIELD]} fields ({lines[UPPER]} upper, {lines[LOWER]} lower, "
        f"{lines[NOLINES]} without field lines), {kinds[REPEAT]} repeats, {kinds[BLACK]} black, {kinds[NOTICE]} of the notice; "
        f"{jumps} places where the field numbers do not count on; {held} held field periods\n"
        f"output: {first_field} field first, {counts['as-is']} periods as recorded, "
        f"{counts['shift']} moved half a line, {counts['insert']} inserted, {counts['black']} black, "
        f"{counts['notice']} notice pictures left out"
    )


def parse_sar(raw_sar):
    try:
        parts = raw_sar.split(":")
        sn = int(parts[0])
        sd = int(parts[1])
        if sn > 0 and sd > 0:
            return sn, sd
    except (ValueError, IndexError):
        pass
    return 1, 2


def colour_flags(info):
    flags = []
    mapping = (
        ("color_space", "-colorspace"),
        ("color_primaries", "-color_primaries"),
        ("color_transfer", "-color_trc"),
        ("color_range", "-color_range"),
    )
    for key, flag in mapping:
        val = info.get(key)
        if val and val != "unknown":
            flags.extend([flag, val])
    return flags


@contextmanager
def progress_bar(total, stream):
    """Report completed field periods. Only a successful exit gets a full bar."""
    if stream is None:
        yield lambda done: None
        return

    block = "\u2588"
    try:
        block.encode(stream.encoding or "ascii")
    except UnicodeEncodeError:
        block = "#"
    last_progress = -1

    def show(done):
        nonlocal last_progress
        # Round down so even the penultimate field stays below 100.0%.
        tenths = done * 1000 // total
        if tenths == last_progress:
            return
        last_progress = tenths
        filled = tenths * 40 // 1000
        print(f"Progress: [{block * filled:40}] {tenths / 10:.1f}%", end="\r", file=stream, flush=True)

    try:
        yield show
        show(total)
    finally:
        print(file=stream)


def convert(args):
    info, pts = probe(args.input)
    if info["codec_name"] != "hevc":
        sys.exit(f"{args.input}: {info['codec_name']} video, expected the recorder's HEVC")
    w = int(info["width"])
    h = int(info["height"])
    if h not in (NTSC_FIELD_HEIGHT, PAL_FIELD_HEIGHT):
        sys.exit(f"{args.input}: {w} x {h}, not a recording of field pictures (240 or 288 lines)")

    marks = read_marks(args.input)
    if len(marks) != len(pts):
        sys.exit(f"{args.input}: {len(marks)} pictures in the stream but {len(pts)} samples in the file")

    spans, tick = spans_of(pts)
    fields = Fields(w, h)
    first_guess = None
    if not any(m is not None for m in marks):
        first_guess, votes, pairs = guess_first_parity(args.input, fields)
        first_name = "upper" if first_guess == UPPER else "lower"
        print(
            f"no field marks in this file: taking the fields as alternating, first picture "
            f"{first_name} ({abs(votes)} of {pairs} pairs more one way than the other). "
            f"Wrong from the first repeated or cut picture on, if there is one.",
            file=sys.stderr,
        )

    order, slots, counts = plan_slots(marks, spans, first_guess)
    print(describe(marks, spans, counts, order), file=sys.stderr)
    if args.marks:
        return 0
    if not slots:
        sys.exit(f"{args.input}: no footage pictures (only the notice card)")

    tb_num, tb_den = (int(x) for x in info["time_base"].split("/"))
    field_rate = f"{tb_den}/{tb_num * tick}"  # one field period is `tick` time-base units
    frame_rate = f"{tb_den}/{tb_num * tick * 2}"
    sn, sd = parse_sar(info.get("sample_aspect_ratio", "1:2"))
    out_sar = f"{2 * sn}/{sd}"
    par = "tff" if order == UPPER else "bff"
    colour = colour_flags(info)
    size = f"{w}x{2 * h}"
    crf = str(args.crf)
    made = recorded_at(info, args.input)
    date = ["-metadata", "creation_time=" + time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(made))] if made else []

    if args.codec == "hevc":
        codec = ["-c:v", "libx265", "-preset", "medium", "-crf", crf, "-tag:v", "hvc1", "-x265-params", "log-level=error"]
    else:
        codec = ["-c:v", "libx264", "-preset", "slow", "-crf", crf]

    if args.mode == "weave":
        rate = field_rate
        vf = f"setsar={out_sar}"
        extra = []
    elif args.mode == "interlaced":
        if args.codec != "h264":
            sys.exit("interlaced output is H.264 only: players do not deinterlace HEVC frames by themselves")
        rate = frame_rate
        vf = f"setfield={par},setsar={out_sar}"
        extra = ["-flags", "+ildct+ilme", "-x264-params", f"{par}=1"]
    else:
        rate = frame_rate
        extra = []
        if args.mode == "deint":
            vf = f"setfield={par},bwdif=mode=send_field:parity={par}:deint=all,setsar={out_sar}"
        else:
            vf = f"setfield={par},yadif=mode=send_field:parity={par}:deint=all,mcdeint=mode=medium:parity={par}:qp=10,setsar={out_sar}"

    # Put colour tags on raw input as well as output so ffmpeg doesn't convert pixels (it assumes BT.601 for untagged SD).
    enc_cmd = (
        ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "nv12", "-s", size, "-framerate", rate]
        + colour
        + ["-i", "-", "-vf", vf]
        + codec
        + extra
        + ["-pix_fmt", "yuv420p"]
        + colour
        + date
        + ["-movflags", "+faststart", args.output]
    )
    dec_cmd = [
        "ffmpeg", "-v", "error", "-i", args.input, "-map", "0:v:0",
        "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "nv12", "-",
    ]
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
    dec = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)

    psize = fields.ysize + fields.csize
    at = -1
    picture = None
    held = None  # previous period's field (weave), or first field of an open pair
    written = 0

    def field_of(index, parity, make):
        nonlocal at, picture
        while at < index:
            picture = dec.stdout.read(psize)
            if len(picture) < psize:
                sys.exit(f"the decoder gave {at + 1} pictures, the file lists {len(marks)}")
            at += 1
        if make == "black":
            return fields.black
        if make in ("shift", "insert"):
            return fields.shift(picture, parity)
        return picture

    progress = sys.stderr if not args.noprogress and sys.stderr.isatty() else None
    with progress_bar(len(slots), progress) as show_progress:
        for slot_index, (index, parity, make) in enumerate(slots):
            show_progress(slot_index)
            cur = field_of(index, parity, make)
            if args.mode == "weave":
                other = held if held is not None else fields.shift(cur, parity ^ 1)
                frame = fields.weave(cur, other) if parity == UPPER else fields.weave(other, cur)
                enc.stdin.write(frame)
                held = cur
                written += 1
            elif held is None:
                held = (cur, parity)
            else:
                first, first_parity = held
                frame = fields.weave(first, cur) if first_parity == UPPER else fields.weave(cur, first)
                enc.stdin.write(frame)
                held = None
                written += 1

        if args.mode != "weave" and held is not None:
            # Odd number of periods: pair the final field with a shifted copy of itself.
            first, first_parity = held
            partner = fields.shift(first, first_parity ^ 1)
            frame = fields.weave(first, partner) if first_parity == UPPER else fields.weave(partner, first)
            enc.stdin.write(frame)
            written += 1

        enc.stdin.close()
        dec.stdout.close()
        rc = enc.wait()
        dec.wait()
        if rc:
            sys.exit(f"ffmpeg failed writing {args.output} (exit {rc})")

    if made:
        try:
            os.utime(args.output, (made, made))
        except OSError:
            pass  # not a file that can be dated (a pipe, a device): its header still holds the date
    print(f"wrote {args.output}: {written} frames into ffmpeg at {rate} per second, mode {args.mode}", file=sys.stderr)
    return 0


def selftest():
    import io

    checks = 0

    def field_mark(n, lines, epoch=1):
        return Mark(lines, FIELD, n, epoch)

    def field_marks(parities):
        return [field_mark(k, int(c)) for k, c in enumerate(parities)]

    def check(cond):
        nonlocal checks
        assert cond
        checks += 1

    def alternating(slots):
        parities = [p for _, p, _ in slots]
        return all(a != b for a, b in zip(parities, parities[1:]))

    # Clean recording, starting with either parity.
    for start in (UPPER, LOWER):
        marks = [field_mark(100 + k, (start + k) % 2) for k in range(9)]
        order, slots, c = plan_slots(marks, [1] * 9)
        check(order == start and alternating(slots) and c["as-is"] == 9 and c["shift"] == 0 and c["insert"] == 0)

    # Repeat over one missing field: lands on the opposite parity, so shift instead of inserting.
    marks = [field_mark(1, 0), field_mark(2, 1), Mark(1, REPEAT, 2, 1), field_mark(4, 1), field_mark(5, 0)]
    order, slots, c = plan_slots(marks, [1] * 5)
    makes = [m for _, _, m in slots]
    check(alternating(slots) and len(slots) == 5 and makes == ["as-is", "as-is", "shift", "as-is", "as-is"])

    # Two repeats over two missing fields: one fits as-is, one shifts.
    marks = [
        field_mark(1, 0),
        field_mark(2, 1),
        Mark(1, REPEAT, 2, 1),
        Mark(1, REPEAT, 2, 1),
        field_mark(5, 0),
    ]
    order, slots, c = plan_slots(marks, [1] * 5)
    check(alternating(slots) and c["shift"] == 1 and c["as-is"] == 4 and c["insert"] == 0)

    # Cut of an odd number of fields: parities collide, so one shifted period is inserted.
    marks = [field_mark(1, 0), field_mark(2, 1), field_mark(6, 1), field_mark(7, 0)]
    order, slots, c = plan_slots(marks, [1] * 4)
    check(
        alternating(slots)
        and len(slots) == 5
        and c["insert"] == 1
        and slots[2] == (2, UPPER, "insert")
        and slots[3] == (2, LOWER, "as-is")
    )

    # Cut of an even number of fields: nothing to insert or shift.
    marks = [field_mark(1, 0), field_mark(2, 1), field_mark(5, 0), field_mark(6, 1)]
    order, slots, c = plan_slots(marks, [1] * 4)
    check(alternating(slots) and len(slots) == 4 and c["insert"] == 0 and c["shift"] == 0)

    # Parity flips for good while the field numbers count on: one insert, then as recorded again.
    marks = field_marks("01010110001010101")
    order, slots, c = plan_slots(marks, [1] * len(marks))
    check(alternating(slots) and c["insert"] == 1 and c["shift"] == 2)
    check(slots[9] == (9, LOWER, "insert"))

    # A lone wrong parity is only shifted.
    order, slots, c = plan_slots(field_marks("01010001010101"), [1] * 14)
    check(alternating(slots) and c["insert"] == 0 and c["shift"] == 1)

    # A flip needs four more alternating fields to confirm it.
    order, slots, c = plan_slots(field_marks("011010"), [1] * 6)
    check(c["insert"] == 0 and c["shift"] == 4)
    order, slots, c = plan_slots(field_marks("0110101"), [1] * 7)
    check(c["insert"] == 1 and c["shift"] == 0)

    # A held picture anywhere in the five fields can restore parity without an insert.
    marks = field_marks("01101010")
    for held in range(2, 7):
        spans = [1] * len(marks)
        spans[held] = 2
        order, slots, c = plan_slots(marks, spans)
        check(alternating(slots) and len(slots) == 9 and c["insert"] == 0 and c["held"] == 1)
        check(slots[held + 1][2] == "as-is")

    # Decoder restart with the same parity again.
    marks = [field_mark(1, 0), field_mark(2, 1, 1), field_mark(0, 1, 2), field_mark(1, 0, 2)]
    order, slots, c = plan_slots(marks, [1] * 4)
    check(alternating(slots) and c["insert"] == 1)

    # Black pictures and a picture without a mark take whatever parity their period has.
    marks = [field_mark(1, 1), Mark(NOLINES, BLACK, 2, 1), Mark(NOLINES, BLACK, 2, 1), None, field_mark(5, 1)]
    order, slots, c = plan_slots(marks, [1] * 5)
    check(order == LOWER and alternating(slots) and c["black"] == 2 and c["unmarked"] == 1 and len(slots) == 5)

    # Held sample lasting three periods: the middle one is shifted.
    marks = [field_mark(1, 0), field_mark(2, 1), field_mark(5, 0)]
    order, slots, c = plan_slots(marks, [1, 3, 1])
    check(alternating(slots) and len(slots) == 5 and c["held"] == 2 and c["shift"] == 1)

    # Leading notice card: gets no output slots regardless of duration; footage indices still count it.
    card = Mark(NOLINES, NOTICE, 0, 0)
    marks = [card] * 60 + [field_mark(100 + k, k % 2) for k in range(6)]
    order, slots, c = plan_slots(marks, [1] * 66)
    check(order == UPPER and alternating(slots) and len(slots) == 6 and c["notice"] == 60 and c["as-is"] == 6)
    check([i for i, _, _ in slots] == list(range(60, 66)))

    # Single notice sample lasting a full second (span 60) must not count as held periods.
    order, slots, c = plan_slots([card, field_mark(7, 1), field_mark(8, 0)], [60, 1, 1])
    check(order == LOWER and len(slots) == 2 and c["notice"] == 1 and c["held"] == 0 and slots[0] == (1, LOWER, "as-is"))

    summary = describe(
        [card] * 60 + [field_mark(1, 0)],
        [1] * 61,
        {"as-is": 1, "shift": 0, "insert": 0, "black": 0, "notice": 60},
        UPPER,
    )
    check("60 of the notice" in summary and "60 notice pictures left out" in summary)

    notice_nal = bytes([0x4E, 0x01, 5, 35]) + UUID + b"1xi0000000000000000" + b"\x80"
    nm = parse_mark(notice_nal)
    check(nm is not None and nm.kind == NOTICE and nm.lines == NOLINES and nm.field == 0 and nm.epoch == 0)

    # No marks at all: alternate from the guess.
    order, slots, c = plan_slots([None] * 6, [1] * 6, LOWER)
    check(order == LOWER and alternating(slots) and c["shift"] == 0 and c["unmarked"] == 6)

    # Mark bytes as written by the recorder.
    nal = bytes([0x4E, 0x01, 5, 35]) + UUID + b"11r0001a3f100000002" + b"\x80"
    m = parse_mark(nal)
    check(m is not None and m.lines == LOWER and m.kind == REPEAT and m.field == 0x1A3F1 and m.epoch == 2)
    bad_version = nal[:20] + b"2" + nal[21:]
    bad_uuid = nal[:5] + b"\x00" + nal[6:]
    check(parse_mark(bad_version) is None and parse_mark(bad_uuid) is None)

    stream = (
        b"\x00\x00\x00\x01" + nal
        + b"\x00\x00\x00\x01\x26\x01\xaf\x10"
        + b"\x00\x00\x01\x02\x01\xd0\x11"
        + b"\x00\x00\x01\x02\x01\x50\x11"
    )
    got = marks_of(stream)
    check(len(got) == 2 and got[0].field == 0x1A3F1 and got[1] is None)

    # Shifting half a line and weaving.
    fl = Fields(4, 4)
    pic = bytes([10] * 4 + [20] * 4 + [30] * 4 + [40] * 4) + bytes([100] * 4 + [120] * 4)
    down = fl.shift(pic, LOWER)
    up = fl.shift(pic, UPPER)
    expected_down_y = bytes([15] * 4 + [25] * 4 + [35] * 4 + [40] * 4)
    expected_up_y = bytes([10] * 4 + [15] * 4 + [25] * 4 + [35] * 4)
    check(down[:16] == expected_down_y and up[:16] == expected_up_y)
    check(down[16:] == bytes([110] * 4 + [120] * 4) and up[16:] == bytes([100] * 4 + [110] * 4))

    frame = fl.weave(pic, down)
    expected_frame_y = bytes([10] * 4 + [15] * 4 + [20] * 4 + [25] * 4 + [30] * 4 + [35] * 4 + [40] * 4 + [40] * 4)
    check(bytes(frame[:32]) == expected_frame_y)
    check(bytes(frame[32:]) == bytes([100] * 4 + [110] * 4 + [120] * 4 + [120] * 4))
    check(spans_of([0, 1001, 2002, 5005, 6006]) == ([1, 1, 3, 1, 1], 1001))

    # Adjacent fields can show the same percentage. Only successful encoding gets 100%.
    log = io.StringIO()
    with progress_bar(2121, log) as show:
        show(0)
        show(1)
        show(2120)
        pending = log.getvalue()
        check(pending.count(" 0.0%") == 1 and "99.9%" in pending and "100.0%" not in pending)
    check(log.getvalue().count("100.0%") == 1 and log.getvalue().endswith("\n"))

    raw = io.BytesIO()
    with io.TextIOWrapper(raw, encoding="ascii") as ascii_log:
        try:
            with progress_bar(2, ascii_log) as show:
                show(1)
                raise SystemExit(1)
        except SystemExit:
            pass
        ascii_log.flush()
        failed = raw.getvalue()
        check(b"#" in failed and b"100.0%" not in failed and failed.endswith(b"\n"))

    # The date of a recording: its header's, else the file's; a clock that was never set gives none.
    check(recorded_at({"tags": {"creation_time": "2026-12-09T14:09:55.000000Z"}}, __file__) == 1796825395)
    check(recorded_at({"tags": {"creation_time": "1970-01-01T00:00:00.000000Z"}}, __file__) == os.path.getmtime(__file__))
    check(recorded_at({}, __file__) == os.path.getmtime(__file__))
    check(recorded_at({}, os.path.join(os.path.dirname(__file__), "no such file")) is None)

    print(f"selftest: {checks} checks passed")
    return 0


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--selftest":
        return selftest()
    ap = argparse.ArgumentParser(description="Full-height video from an analog DVR recording of field pictures.")
    ap.add_argument("input")
    ap.add_argument("output", nargs="?")
    ap.add_argument("--mode", choices=("deint", "mcdeint", "interlaced", "weave"), default="deint")
    ap.add_argument("--codec", choices=("h264", "hevc"), default="h264")
    ap.add_argument("--crf", type=int, default=16)
    ap.add_argument("--marks", action="store_true", help="only report what the file says about its pictures")
    ap.add_argument("--noprogress", action="store_true", help="do not show the conversion progress bar")
    args = ap.parse_args()
    if not args.marks and not args.output:
        ap.error("OUT.mp4 is missing")
    return convert(args)


if __name__ == "__main__":
    sys.exit(main())
