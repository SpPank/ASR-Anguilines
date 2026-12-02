"""Builds the encrypted "tape" media that tape-player.js plays on desktop (any speed down to a dead stop, like HAP).

    python build_tape.py SOURCE.mp4 OUT_DIR KEY_FILE [FFMPEG.exe]

Video: 1280x1600 H.264 with a full frame every GOP frames and no B-frames, so any frame can be shown by decoding at
most GOP frames. Packed into v_*.tkv files of CHUNK frames.
Audio: 48 kHz stereo 16-bit PCM in a_*.tkv files of AUDIO_SECONDS, so it streams without gaps and nothing has to be
decoded to memory up front.
Every file is AES-128-CBC encrypted with the same key as the HLS stream (its own random IV, listed in index.json).

Put OUT_DIR inside the HLS folder as "tape": server.py and the Worker serve it from there. Never publish the key.
"""
import json, os, re, subprocess, sys, tempfile, wave
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

SRC, OUT, KEYFILE = sys.argv[1:4]
FFMPEG = sys.argv[4] if len(sys.argv) > 4 else 'ffmpeg'
W, H, GOP, CHUNK, CRF = 1280, 1600, 8, 64, 20
RATE, AUDIO_SECONDS = 48000, 4
KEY = open(KEYFILE, 'rb').read()
assert len(KEY) == 16, 'the key must be 16 bytes'
os.makedirs(OUT, exist_ok=True)


def save(name, data):
    iv = os.urandom(16)
    p = padding.PKCS7(128).padder()
    e = Cipher(algorithms.AES(KEY), modes.CBC(iv)).encryptor()
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(e.update(p.update(data) + p.finalize()) + e.finalize())
    return {'file': name, 'iv': iv.hex()}


def frame_starts(data):
    """Where each access unit (one frame) starts: at its delimiter, NAL type 9."""
    out = []
    for m in re.finditer(b'\x00\x00\x01\x09', data):
        i = m.start()
        out.append(i - 1 if i and data[i - 1] == 0 else i)
    return out + [len(data)]


tmp = tempfile.mkdtemp()
h264, wav = os.path.join(tmp, 'v.h264'), os.path.join(tmp, 'a.wav')
probe = os.path.join(os.path.dirname(FFMPEG), os.path.basename(FFMPEG).replace('ffmpeg', 'ffprobe'))
fps = subprocess.run([probe, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of',
                      'csv=p=0', SRC], capture_output=True, text=True, check=True).stdout.strip().rstrip(',')
fn, fd = map(int, fps.split('/'))

subprocess.run([FFMPEG, '-y', '-v', 'error', '-stats', '-i', SRC, '-map', '0:v:0', '-an',
                '-vf', f'scale={W}:{H}:flags=lanczos', '-c:v', 'libx264', '-preset', 'slow', '-crf', str(CRF),
                '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.2', '-x264-params',
                f'keyint={GOP}:min-keyint={GOP}:scenecut=0:bframes=0:aud=1:repeat-headers=1', '-f', 'h264', h264], check=True)
subprocess.run([FFMPEG, '-y', '-v', 'error', '-i', SRC, '-map', '0:a:0', '-ac', '2', '-ar', str(RATE),
                '-c:a', 'pcm_s16le', wav], check=True)

data = open(h264, 'rb').read()
at = frame_starts(data)
n = len(at) - 1
for k in range(0, n, GOP):
    assert re.search(b'\x00\x00\x01[\x25\x45\x65]', data[at[k]:at[k + 1]]), f'frame {k} should be a full frame'

for f in os.listdir(OUT):                        # only this script's own output
    if re.fullmatch(r'([va]_\d{5}\.tkv|index\.json)', f):
        os.remove(os.path.join(OUT, f))

video = []
for c, k in enumerate(range(0, n, CHUNK)):
    end = min(n, k + CHUNK)
    video.append({**save(f'v_{c:05d}.tkv', data[at[k]:at[end]]), 'sizes': [at[i + 1] - at[i] for i in range(k, end)]})

with wave.open(wav) as w:
    pcm = w.readframes(w.getnframes())
total = round(n * fd / fn * RATE)                # exactly as long as the picture
pcm = pcm[:total * 4].ljust(total * 4, b'\0')
step = RATE * AUDIO_SECONDS * 4
audio = [save(f'a_{c:05d}.tkv', pcm[i:i + step]) for c, i in enumerate(range(0, len(pcm), step))]

with open(os.path.join(OUT, 'index.json'), 'w') as f:
    json.dump({'codec': 'avc1.64002a', 'width': W, 'height': H, 'fpsNum': fn, 'fpsDen': fd, 'frames': n, 'gop': GOP,
               'chunkFrames': CHUNK, 'chunks': video, 'key': 'key',
               'audio': {'rate': RATE, 'samples': total, 'chunkSamples': RATE * AUDIO_SECONDS, 'chunks': audio}}, f)
size = sum(os.path.getsize(os.path.join(OUT, x)) for x in os.listdir(OUT))
print(f'{n} frames, {len(video)} video + {len(audio)} audio files, {size / 1e6:.0f} MB')
