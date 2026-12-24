#!/bin/sh
# Writes the clips that read-video.test.ts reads. Run it only to change them, then commit the result.
set -eu
cd "$(dirname "$0")"

encode() { ffmpeg -y -v error "$@"; }

encode \
  -f lavfi -i color=red:s=160x90:r=10:d=0.2 -f lavfi -i color=blue:s=160x90:r=10:d=3.8 \
  -f lavfi -i sine=frequency=880:duration=4 \
  -f lavfi -i color=red:s=160x90:r=10:d=1 -f lavfi -i color=blue:s=160x90:r=10:d=2 \
  -f lavfi -i color=red:s=128x96:r=25:d=3 \
  -f lavfi -i color=s=32x32:r=1:d=62 -f lavfi -i sine=duration=62:sample_rate=8000 \
  -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0[clip];[3:v][4:v]concat=n=2:v=1:a=0[colors]' \
  -map '[clip]' -map 2:a -c:v mpeg4 -c:a aac -b:a 24k clip.mp4 \
  -map '[colors]' -c:v mpeg2video -f mpegts colors.mpegts \
  -map 5:v -c:v mpeg2video -f mpeg tail.mpg \
  -map 6:v -map 7:a -c:v mpeg4 -c:a aac -b:a 8k long.mp4
encode \
  -i clip.mp4 -itsoffset 0.8 -i clip.mp4 -itsoffset 2 -i clip.mp4 -t 0.1 -i clip.mp4 \
  -map 0:v -c copy silent.mp4 \
  -map 1:v -map 0:a -c copy offset.mp4 \
  -map 0:v -map 2:a -c:v mpeg2video -c:a mp2 -b:a 64k -f mpegts delayed-audio.mpegts \
  -map 2:v -map 0:a -c:v mpeg2video -c:a mp2 -b:a 64k -f mpegts delayed-video.mpegts \
  -map 0:a -c:a libvorbis tone.ogg \
  -map 0:a -map 0:v -c:a libvorbis -c:v libtheora mixed.ogg \
  -map 3:v -map 0:a -c copy tail.mp4 \
  -map 3:v -map 0:a -c copy tail.mkv
