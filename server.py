"""Static server for the projection room + the video as an encrypted HLS stream.

    python server.py PORT "C:\\path\\to\\ASR_hls" "C:\\path\\to\\ASR_hls_key\\stream.key"

/hls/stream.m3u8   the playlist; its key link is rewritten on every request into a signed link that
                   expires after KEY_TTL seconds
/hls/key?t=...     the AES-128 key: only for a valid, unexpired signed link, requested by this site's own page
/hls/seg_*.tkv     the encrypted chunks (AES-128): only for this site's own page
/hls/tape/...      the desktop player's version (build_tape.py): index.json, with the same kind of key link, and its
                   encrypted video (v_*.tkv) and sound (a_*.tkv) files

The plain video file is NOT served anywhere. This is a deterrent, not DRM: the browser has to receive the key
to play the video, so a determined person can still capture it (or screen-record). It stops "Save video as",
copying a file link, and download extensions that don't decrypt HLS.

The HLS folder and the key stay where they are (outside this OneDrive web folder). Never publish the key
file itself or put it in a repository.
"""
import os, sys, re, time, json, hmac, hashlib
from urllib.parse import urlparse, parse_qs
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8766
HLS_DIR = sys.argv[2] if len(sys.argv) > 2 else None
KEY_FILE = sys.argv[3] if len(sys.argv) > 3 else None
KEY_TTL = 300                     # seconds a signed key link stays valid
SECRET = os.urandom(32)           # signs key links; new on every server start (old links stop working)
SEG_RE = re.compile(r'^(seg_\d{5}|tape/[va]_\d{5})\.tkv$')


def sign(exp):
    return hmac.new(SECRET, str(exp).encode(), hashlib.sha256).hexdigest()[:32]


def token_ok(tok):
    try:
        exp, sig = tok.split('.', 1)
        return int(exp) >= time.time() and hmac.compare_digest(sig, sign(int(exp)))
    except Exception:
        return False


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def same_site(self):
        """Requested by this site's own page (not typed into the address bar, not another site, not a bare script).
        Browsers send Sec-Fetch-Site; older ones only a Referer."""
        site = self.headers.get('Sec-Fetch-Site')
        if site is not None:
            return site == 'same-origin'
        ref = self.headers.get('Referer', '')
        host = self.headers.get('Host', '')
        return bool(host) and urlparse(ref).netloc == host

    def send_bytes(self, data, ctype):
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path.startswith('/hls/'):
            return self.serve_hls(url)
        return super().do_GET()

    def serve_hls(self, url):
        if not HLS_DIR or not KEY_FILE:
            return self.send_error(404, 'no stream configured')
        if not self.same_site():
            return self.send_error(403)
        name = url.path[len('/hls/'):]
        if name == 'stream.m3u8':
            with open(os.path.join(HLS_DIR, 'stream.m3u8'), encoding='utf-8') as f:
                text = f.read()
            exp = int(time.time()) + KEY_TTL
            text = text.replace('URI="key"', f'URI="key?t={exp}.{sign(exp)}"')
            return self.send_bytes(text.encode(), 'application/vnd.apple.mpegurl')
        if name == 'tape/index.json':
            path = os.path.join(HLS_DIR, 'tape', 'index.json')
            if not os.path.isfile(path):
                return self.send_error(404)
            with open(path, encoding='utf-8') as f:
                index = json.load(f)
            exp = int(time.time()) + KEY_TTL
            index['key'] = f'../key?t={exp}.{sign(exp)}'
            return self.send_bytes(json.dumps(index).encode(), 'application/json')
        if name == 'key':
            tok = parse_qs(url.query).get('t', [''])[0]
            if not token_ok(tok):
                return self.send_error(403)
            with open(KEY_FILE, 'rb') as f:
                return self.send_bytes(f.read(), 'application/octet-stream')
        if SEG_RE.match(name):
            path = os.path.join(HLS_DIR, name)
            if not os.path.isfile(path):
                return self.send_error(404)
            with open(path, 'rb') as f:
                data = f.read()
            try:
                return self.send_bytes(data, 'application/octet-stream')
            except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
                return   # the player cancels requests when seeking
        return self.send_error(404)

    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ''
        if '.tkv' not in line:                       # don't log every chunk
            super().log_message(fmt, *args)


if __name__ == '__main__':
    print(f'serving {ROOT} on http://localhost:{PORT}  stream: {HLS_DIR}')
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
