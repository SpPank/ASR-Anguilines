# ASR Anguilines

Interactive web presentation of *A Separate Reality (Anguilines)*: the 1920×2400 video projected onto a wall and
floor in a 3D room (three.js), with the artist statement, section credits and special thanks typed out beside it in
eight languages. Phones get the video flat at screen width instead of the 3D room.

## Run locally

The page needs a small Python server, which streams the video as encrypted HLS:

```
python server.py 8766 "path/to/ASR_hls" "path/to/ASR_hls_key/stream.key"
```

Then open http://localhost:8766.

## Build the encrypted stream

The video, its encrypted chunks and the key are not in this repository. To make them from a 1280×1600 MP4
(H.264 + AAC):

1. Create a random 16-byte key file (`stream.key`) and a key-info file (`keyinfo.txt`) with three lines: `key`,
   the path to `stream.key`, and a random 32-hex-digit IV.
2. Cut and encrypt with ffmpeg:

   ```
   ffmpeg -i ASR_1280x1600.mp4 -map 0:v:0 -map 0:a:0 -c copy -f hls -hls_time 6 -hls_playlist_type vod \
     -hls_segment_type mpegts -hls_key_info_file ASR_hls_key/keyinfo.txt \
     -hls_segment_filename "ASR_hls/seg_%05d.tkv" ASR_hls/stream.m3u8
   ```

`server.py` rewrites the playlist's key link into a signed link that expires after 5 minutes, and only hands out
the key and the chunks to requests from the page itself. It's a deterrent against casual downloading, not DRM.
Never publish the key file.

## Fonts

- Jost, bundled in `fonts/` (SIL Open Font License, see `fonts/OFL.txt`).
- GT Cinetype (Grilli Type) is used for the ÅRT ĈLUB name but is not included (commercial license). Add
  `fonts/GT-Cinetype-Regular.woff2` yourself if you hold a license; otherwise that name shows in Jost.
