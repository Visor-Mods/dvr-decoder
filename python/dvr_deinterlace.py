#!/usr/bin/env python3
"""Make a full-height video from an analog DVR recording. Host tool; nothing here talks to a device.

  python3 dvr_deinterlace.py IN.MP4 OUT.mp4 [--mode deint|mcdeint|interlaced|weave] [--codec h264|hevc] [--crf N]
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
the mark the recorder writes with every picture (plugins/analog-video/src/dvr/g3_dvr_fieldmark.h). The output
keeps the recording's timeline: one field period per picture, a held sample as many as it lasts. Where the
recording cut time out and the fields no longer alternate, one field is put in (made from its neighbour) so
the two parities stay in step.

A recording without marks (made before the recorder wrote them) is converted by finding, from the pictures,
which way round its fields alternate. That is right only while nothing was repeated or cut out.

Needs ffmpeg and ffprobe on the PATH. Standard library only.
"""
import argparse
import json
import subprocess
import sys

UUID = bytes.fromhex("a896e984e1f1d6e59b9c78c1a76d69af")
UPPER, LOWER, NOLINES = 0, 1, 2
FIELD, REPEAT, BLACK = "n", "r", "b"


class Mark:
    __slots__ = ("lines", "kind", "field", "epoch")

    def __init__(self, lines, kind, field, epoch):
        self.lines, self.kind, self.field, self.epoch = lines, kind, field, epoch

    def __repr__(self):
        return f"{'01x'[self.lines]}{self.kind}{self.field:08x}/{self.epoch:x}"


def parse_mark(nal):
    """The mark in one NAL (without start code), or None."""
    if len(nal) < 39 or (nal[0] >> 1) & 63 != 39 or nal[2] != 5 or nal[3] != 35 or nal[4:20] != UUID:
        return None
    text = nal[20:39]
    if text[0:1] != b"1":
        return None
    try:
        field, epoch = int(text[3:11], 16), int(text[11:19], 16)
    except ValueError:
        return None
    lines = {b"0": UPPER, b"1": LOWER}.get(text[1:2], NOLINES)
    kind = {b"r": REPEAT, b"b": BLACK}.get(text[2:3], FIELD)
    return Mark(lines, kind, field, epoch)


def marks_of(stream):
    """One entry per picture of an Annex-B HEVC stream: its mark or None."""
    out, pending, pos, n = [], None, stream.find(b"\x00\x00\x01"), len(stream)
    while pos >= 0:
        start = pos + 3
        nxt = stream.find(b"\x00\x00\x01", start)
        end = n if nxt < 0 else nxt
        if start + 3 <= end:
            kind = (stream[start] >> 1) & 63
            if kind == 39:
                mark = parse_mark(stream[start:end].rstrip(b"\x00"))
                if mark is not None:
                    pending = mark
            elif kind < 32 and stream[start + 2] & 0x80:          # first slice of a picture
                out.append(pending)
                pending = None
        pos = nxt
    return out


def plan_slots(marks, spans, first_guess=None):
    """What goes into each field period of the output.

    marks: per picture its Mark or None; spans: how many field periods each picture lasts in the file.
    Returns (order, slots, counts): order = parity of the first slot, slots = list of
    (picture index, parity wanted, make) where make is 'as-is', 'shift' (the picture's lines moved half a line
    to the other parity), 'black', or 'insert' (a shifted copy put in as an extra period)."""
    slots, counts = [], {"as-is": 0, "shift": 0, "black": 0, "insert": 0, "unmarked": 0, "held": 0}
    want, last, guess = None, None, first_guess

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
        if mark is None:
            counts["unmarked"] += 1
            if guess is not None:
                parity, guess = guess, guess ^ 1                 # no marks at all: they alternate
            else:
                parity = NOLINES                                   # one lost mark: take the picture as it comes
            put(i, "as-is", parity)
        elif mark.kind == BLACK:
            put(i, "black", NOLINES)
        elif mark.kind == REPEAT:
            put(i, "as-is", mark.lines)                           # shifted when its parity is not this period's
        else:
            jump = last is not None and (mark.epoch != last.epoch or (mark.field | last.field) & 0x80000000
                                         or mark.field != (last.field + 1) & 0xffffffff)
            if jump and want is not None and mark.lines in (UPPER, LOWER) and mark.lines != want:
                slots.append((i, want, "insert")); counts["insert"] += 1; want ^= 1
            put(i, "as-is", mark.lines)
            last = mark
        parity = marks[i].lines if marks[i] is not None else NOLINES
        for _ in range(span - 1):                                 # a held sample: the same picture again
            counts["held"] += 1
            put(i, "as-is", parity)
    order = slots[0][1] if slots else UPPER
    return order, slots, counts


class Fields:
    """Field pictures as bytes, and the three things done to them."""

    def __init__(self, width, height):
        self.w, self.h, self.ch = width, height, height // 2
        self.ysize, self.csize = width * height, width * (height // 2)
        self.black = bytes([16]) * self.ysize + bytes([128]) * self.csize
        self._fe = {}

    def _mean(self, a, b):
        n = len(a)
        if n not in self._fe:
            self._fe[n] = int.from_bytes(b"\xfe" * n, "little")
        fe = self._fe[n]
        x, y = int.from_bytes(a, "little"), int.from_bytes(b, "little")
        return ((x | y) - (((x ^ y) & fe) >> 1)).to_bytes(n, "little")     # per byte (a + b + 1) >> 1, as g3_dvr_weave.h

    def _shift_plane(self, plane, to):
        w = self.w
        if to == LOWER:      # half a line down: the mean of each line and the one below it
            return self._mean(plane[:-w], plane[w:]) + plane[-w:]
        return plane[:w] + self._mean(plane[:-w], plane[w:])

    def shift(self, picture, to):
        """The picture's lines moved half a line, onto the lines of parity `to`."""
        return self._shift_plane(picture[:self.ysize], to) + self._shift_plane(picture[self.ysize:], to)

    def weave(self, upper, lower):
        """A frame of twice the height: `upper` on the even lines, `lower` on the odd ones (luma and chroma)."""
        w = self.w
        out = bytearray(2 * (self.ysize + self.csize))
        view = memoryview(out)
        for src_at, dst_at, rows in ((0, 0, self.h), (self.ysize, 2 * self.ysize, self.ch)):
            for r in range(rows):
                s, d = src_at + r * w, dst_at + 2 * r * w
                view[d:d + w] = upper[s:s + w]
                view[d + w:d + 2 * w] = lower[s:s + w]
        return out


def run_json(cmd):
    return json.loads(subprocess.run(cmd, check=True, capture_output=True).stdout)


def probe(path):
    info = run_json(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                     "stream=codec_name,width,height,time_base,sample_aspect_ratio,color_range,color_space,"
                     "color_primaries,color_transfer", "-of", "json", path])["streams"][0]
    rows = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts",
                           "-of", "csv=p=0", path], check=True, capture_output=True, text=True).stdout.split()
    pts = [int(x.strip(",")) for x in rows if x.strip(",").lstrip("-").isdigit()]
    return info, pts


def spans_of(pts):
    """Field periods each picture lasts: the smallest step between two pictures is one period."""
    if len(pts) < 2:
        return [1] * len(pts), 1
    steps = [b - a for a, b in zip(pts, pts[1:])]
    tick = min(s for s in steps if s > 0)
    return [max(1, round(s / tick)) for s in steps] + [1], tick


def guess_first_parity(path, fields, pairs=160):
    """For a file without marks: is its first picture the upper field? Weave pairs both ways, take the smoother."""
    size = fields.ysize + fields.csize
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough",
                            "-frames:v", str(pairs + 1), "-f", "rawvideo", "-pix_fmt", "nv12", "-"], stdout=subprocess.PIPE)
    w, h, votes, prev, index = fields.w, fields.h, 0, None, 0
    cols = range(w // 8, w - w // 8, 9)
    while True:
        cur = dec.stdout.read(size)
        if len(cur) < size:
            break
        if prev is not None:
            a = b = 0                                              # picture `index - 1` on the even lines / on the odd lines
            for r in range(8, h - 8, 3):
                p0, p1, c0, c1 = (r * w, (r + 1) * w, r * w, (r + 1) * w)
                for x in cols:
                    # even = prev: lines p[r], c[r], p[r+1]; even = cur: lines c[r], p[r], c[r+1]
                    a += abs(prev[p0 + x] - cur[c0 + x]) + abs(cur[c0 + x] - prev[p1 + x])
                    b += abs(cur[c0 + x] - prev[p0 + x]) + abs(prev[p0 + x] - cur[c1 + x])
            first_upper = (a < b) == ((index - 1) % 2 == 0)       # the earlier picture is the upper field when a < b
            votes += 1 if first_upper else -1
        prev, index = cur, index + 1
    dec.stdout.close(); dec.wait()
    return (UPPER if votes >= 0 else LOWER), votes, index - 1


def read_marks(path):
    stream = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-bsf:v",
                             "hevc_mp4toannexb", "-f", "hevc", "-"], check=True, capture_output=True).stdout
    return marks_of(stream)


def describe(marks, spans, counts, order):
    kinds = {FIELD: 0, REPEAT: 0, BLACK: 0}
    lines = [0, 0, 0]
    jumps = 0
    last = None
    for m in marks:
        if m is None:
            continue
        kinds[m.kind] += 1
        if m.kind == FIELD:
            lines[m.lines] += 1
            if last is not None and (m.epoch != last.epoch or m.field != (last.field + 1) & 0xffffffff):
                jumps += 1
            last = m
    marked = sum(m is not None for m in marks)
    return (f"{len(marks)} pictures, {marked} marked: {kinds[FIELD]} fields ({lines[UPPER]} upper, {lines[LOWER]} lower, "
            f"{lines[NOLINES]} without field lines), {kinds[REPEAT]} repeats, {kinds[BLACK]} black; "
            f"{jumps} places where the field numbers do not count on; {sum(spans) - len(spans)} held field periods\n"
            f"output: {'upper' if order == UPPER else 'lower'} field first, {counts['as-is']} periods as recorded, "
            f"{counts['shift']} moved half a line, {counts['insert']} put in at a cut, {counts['black']} black")


def convert(args):
    info, pts = probe(args.input)
    if info["codec_name"] != "hevc":
        sys.exit(f"{args.input}: {info['codec_name']} video, expected the recorder's HEVC")
    w, h = int(info["width"]), int(info["height"])
    if h not in (240, 288):
        sys.exit(f"{args.input}: {w} x {h}, not a recording of field pictures (240 or 288 lines)")
    marks = read_marks(args.input)
    if len(marks) != len(pts):
        sys.exit(f"{args.input}: {len(marks)} pictures in the stream but {len(pts)} samples in the file")
    spans, tick = spans_of(pts)
    fields = Fields(w, h)
    first_guess = None
    if not any(m is not None for m in marks):
        first_guess, votes, pairs = guess_first_parity(args.input, fields)
        print(f"no field marks in this file: taking the fields as alternating, first picture "
              f"{'upper' if first_guess == UPPER else 'lower'} ({abs(votes)} of {pairs} pairs more one way than the other). "
              f"Wrong from the first repeated or cut picture on, if there is one.", file=sys.stderr)
    order, slots, counts = plan_slots(marks, spans, first_guess)
    print(describe(marks, spans, counts, order), file=sys.stderr)
    if args.marks:
        return 0

    tb_num, tb_den = (int(x) for x in info["time_base"].split("/"))
    field_rate = f"{tb_den}/{tb_num * tick}"                                   # one field period is `tick` time-base units
    frame_rate = f"{tb_den}/{tb_num * tick * 2}"
    sar = info.get("sample_aspect_ratio", "1:2")
    try:
        sn, sd = (int(x) for x in sar.split(":"))
        if sn <= 0 or sd <= 0:
            raise ValueError
    except ValueError:
        sn, sd = 1, 2
    out_sar = f"{2 * sn}/{sd}"
    tff = order == UPPER
    par = "tff" if tff else "bff"
    colour = []
    for key, flag in (("color_space", "-colorspace"), ("color_primaries", "-color_primaries"),
                      ("color_transfer", "-color_trc"), ("color_range", "-color_range")):
        if info.get(key) and info[key] != "unknown":
            colour += [flag, info[key]]
    size = f"{w}x{2 * h}"
    crf = str(args.crf)
    if args.codec == "hevc":
        codec = ["-c:v", "libx265", "-preset", "medium", "-crf", crf, "-tag:v", "hvc1", "-x265-params", "log-level=error"]
    else:
        codec = ["-c:v", "libx264", "-preset", "slow", "-crf", crf]
    if args.mode == "weave":
        rate, vf, extra = field_rate, f"setsar={out_sar}", []
    elif args.mode == "interlaced":
        if args.codec != "h264":
            sys.exit("interlaced output is H.264 only: players do not deinterlace HEVC frames by themselves")
        rate, vf = frame_rate, f"setfield={par},setsar={out_sar}"
        extra = ["-flags", "+ildct+ilme", "-x264-params", f"{par}=1"]
    else:
        rate, extra = frame_rate, []
        vf = f"setfield={par},bwdif=mode=send_field:parity={par}:deint=all" if args.mode == "deint" else \
             f"setfield={par},yadif=mode=send_field:parity={par}:deint=all,mcdeint=mode=medium:parity={par}:qp=10"
        vf += f",setsar={out_sar}"
    # The colour tags go on the raw input as well as on the output: with an untagged input ffmpeg converts
    # the pixels to the output's matrix (it takes a small untagged picture for BT.601).
    enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "nv12", "-s", size, "-framerate", rate] + colour +
                           ["-i", "-", "-vf", vf] + codec + extra + ["-pix_fmt", "yuv420p"] + colour + ["-movflags", "+faststart", args.output],
                           stdin=subprocess.PIPE)
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-i", args.input, "-map", "0:v:0", "-fps_mode", "passthrough",
                            "-f", "rawvideo", "-pix_fmt", "nv12", "-"], stdout=subprocess.PIPE)
    psize = fields.ysize + fields.csize
    at, picture = -1, None
    held = None                      # the field of the period before (weave), or the first field of an open pair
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

    for index, parity, make in slots:
        cur = field_of(index, parity, make)
        if args.mode == "weave":
            other = held if held is not None else fields.shift(cur, parity ^ 1)
            enc.stdin.write(fields.weave(cur, other) if parity == UPPER else fields.weave(other, cur))
            held, written = cur, written + 1
        elif held is None:
            held = (cur, parity)
        else:
            first, first_parity = held
            enc.stdin.write(fields.weave(first, cur) if first_parity == UPPER else fields.weave(cur, first))
            held, written = None, written + 1
    if args.mode != "weave" and held is not None:                   # an odd number of periods: the last field alone
        first, first_parity = held
        partner = fields.shift(first, first_parity ^ 1)
        enc.stdin.write(fields.weave(first, partner) if first_parity == UPPER else fields.weave(partner, first))
        written += 1
    enc.stdin.close()
    dec.stdout.close()
    rc = enc.wait(); dec.wait()
    if rc:
        sys.exit(f"ffmpeg failed writing {args.output} (exit {rc})")
    print(f"wrote {args.output}: {written} frames into ffmpeg at {rate} per second, mode {args.mode}", file=sys.stderr)
    return 0


def selftest():
    f = lambda n, lines, e=1: Mark(lines, FIELD, n, e)
    checks = 0

    def parities(slots):
        return [p for _, p, _ in slots]

    def alternating(slots):
        ps = parities(slots)
        return all(a != b for a, b in zip(ps, ps[1:]))

    # clean, starting with either parity
    for start in (UPPER, LOWER):
        marks = [f(100 + k, (start + k) % 2) for k in range(9)]
        order, slots, c = plan_slots(marks, [1] * 9)
        assert order == start and alternating(slots) and c["as-is"] == 9 and c["shift"] == 0 and c["insert"] == 0; checks += 1
    # a repeat over one missing field: its period needs the other parity, so it is shifted; nothing put in
    marks = [f(1, 0), f(2, 1), Mark(1, REPEAT, 2, 1), f(4, 1), f(5, 0)]
    order, slots, c = plan_slots(marks, [1] * 5)
    assert alternating(slots) and len(slots) == 5 and [m for _, _, m in slots] == ["as-is", "as-is", "shift", "as-is", "as-is"]; checks += 1
    # two repeats over two missing fields: one of them fits as it is
    marks = [f(1, 0), f(2, 1), Mark(1, REPEAT, 2, 1), Mark(1, REPEAT, 2, 1), f(5, 0)]
    order, slots, c = plan_slots(marks, [1] * 5)
    assert alternating(slots) and c["shift"] == 1 and c["as-is"] == 4 and c["insert"] == 0; checks += 1
    # a cut of an odd number of fields: the parities collide, one period is put in
    marks = [f(1, 0), f(2, 1), f(6, 1), f(7, 0)]
    order, slots, c = plan_slots(marks, [1] * 4)
    assert alternating(slots) and len(slots) == 5 and c["insert"] == 1 and slots[2] == (2, UPPER, "insert") and slots[3] == (2, LOWER, "as-is"); checks += 1
    # a cut of an even number: nothing to do
    marks = [f(1, 0), f(2, 1), f(5, 0), f(6, 1)]
    order, slots, c = plan_slots(marks, [1] * 4)
    assert alternating(slots) and len(slots) == 4 and c["insert"] == 0 and c["shift"] == 0; checks += 1
    # a decoder restart with the same parity again
    marks = [f(1, 0), f(2, 1, 1), f(0, 1, 2), f(1, 0, 2)]
    order, slots, c = plan_slots(marks, [1] * 4)
    assert alternating(slots) and c["insert"] == 1; checks += 1
    # black pictures and a picture without a mark take whatever parity their period has
    marks = [f(1, 1), Mark(NOLINES, BLACK, 2, 1), Mark(NOLINES, BLACK, 2, 1), None, f(5, 1)]
    order, slots, c = plan_slots(marks, [1] * 5)
    assert order == LOWER and alternating(slots) and c["black"] == 2 and c["unmarked"] == 1 and len(slots) == 5; checks += 1
    # a held sample lasts three periods: the middle one is shifted
    marks = [f(1, 0), f(2, 1), f(5, 0)]
    order, slots, c = plan_slots(marks, [1, 3, 1])
    assert alternating(slots) and len(slots) == 5 and c["held"] == 2 and c["shift"] == 1; checks += 1
    # no marks at all: alternate from the guess
    order, slots, c = plan_slots([None] * 6, [1] * 6, LOWER)
    assert order == LOWER and alternating(slots) and c["shift"] == 0 and c["unmarked"] == 6; checks += 1
    # the mark's bytes, as the recorder writes them
    nal = bytes([0x4e, 0x01, 5, 35]) + UUID + b"11r0001a3f100000002" + b"\x80"
    m = parse_mark(nal)
    assert m and m.lines == LOWER and m.kind == REPEAT and m.field == 0x1a3f1 and m.epoch == 2; checks += 1
    assert parse_mark(nal[:20] + b"2" + nal[21:]) is None and parse_mark(nal[:5] + b"\x00" + nal[6:]) is None; checks += 1
    stream = b"\x00\x00\x00\x01" + nal + b"\x00\x00\x00\x01\x26\x01\xaf\x10" + b"\x00\x00\x01\x02\x01\xd0\x11" + b"\x00\x00\x01\x02\x01\x50\x11"
    got = marks_of(stream)
    assert len(got) == 2 and got[0].field == 0x1a3f1 and got[1] is None; checks += 1
    # moving a picture half a line and weaving
    fl = Fields(4, 4)
    pic = bytes([10] * 4 + [20] * 4 + [30] * 4 + [40] * 4) + bytes([100] * 4 + [120] * 4)
    down, up = fl.shift(pic, LOWER), fl.shift(pic, UPPER)
    assert down[:16] == bytes([15] * 4 + [25] * 4 + [35] * 4 + [40] * 4) and up[:16] == bytes([10] * 4 + [15] * 4 + [25] * 4 + [35] * 4); checks += 1
    assert down[16:] == bytes([110] * 4 + [120] * 4) and up[16:] == bytes([100] * 4 + [110] * 4); checks += 1
    frame = fl.weave(pic, down)
    assert bytes(frame[:32]) == bytes([10] * 4 + [15] * 4 + [20] * 4 + [25] * 4 + [30] * 4 + [35] * 4 + [40] * 4 + [40] * 4); checks += 1
    assert bytes(frame[32:]) == bytes([100] * 4 + [110] * 4 + [120] * 4 + [120] * 4); checks += 1
    assert spans_of([0, 1001, 2002, 5005, 6006]) == ([1, 1, 3, 1, 1], 1001); checks += 1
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
    args = ap.parse_args()
    if not args.marks and not args.output:
        ap.error("OUT.mp4 is missing")
    return convert(args)


if __name__ == "__main__":
    sys.exit(main())
