#!/bin/bash
# Stands in for ffmpeg while the reference script runs under test: the call that encodes (it reads raw video
# from its standard input) is not run; its arguments and a checksum of the bytes it is given are written to
# $VISOR_CAPTURE.args, .md5 and .bytes. Every other call goes to the real ffmpeg, $VISOR_FFMPEG.
prev=
for a in "$@"; do
  if [ "$prev" = "-i" ] && [ "$a" = "-" ]; then
    printf '%s\n' "$@" > "$VISOR_CAPTURE.args"
    tee >(wc -c > "$VISOR_CAPTURE.bytes") | md5sum | cut -d' ' -f1 > "$VISOR_CAPTURE.md5"
    wait
    exit 0
  fi
  prev="$a"
done
exec "$VISOR_FFMPEG" "$@"
