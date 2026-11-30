#!/usr/bin/env python3
"""
Imposter LAN host (Python version of server.js, same protocol)
---------------------------------------------------------------
Run this on ONE device (a laptop, or a phone with Termux). Friends on the same Wi-Fi open the
"join" link it prints, type their name, and join. The host device runs the game; this program
only serves the page and passes messages between phones. No internet needed. No packages to install.

    python3 server.py                     (default port 8080)
    python3 server.py --port 9000 --key MYKEY

This Python version is for LAN games (one game on one Wi-Fi). The ONLINE mode with room codes,
for a hosted website, is in server.js (Node):  node server.js --online
"""
import argparse
import json
import os
import queue
import secrets
import select
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_FILES = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/manifest.json': 'manifest.json',
    '/sw.js': 'sw.js',
    '/vendor/tailwind.js': 'vendor/tailwind.js',
    '/icons/icon-180.png': 'icons/icon-180.png',
    '/icons/icon-192.png': 'icons/icon-192.png',
    '/icons/icon-512.png': 'icons/icon-512.png',
}
MIME = {'.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png'}
MAX_BODY = 64 * 1024


def make_key():
    alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    return ''.join(secrets.choice(alphabet) for _ in range(6))


def clean_name(raw):
    if not isinstance(raw, str):
        return ''
    s = ''.join(ch for ch in raw if ord(ch) >= 32 and ord(ch) != 127)
    s = ' '.join(s.split())
    return s[:20].strip()


def lan_addresses(port):
    found = []
    try:  # the address used to reach the outside world (works offline on most systems)
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('10.255.255.255', 1))
        found.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            found.append(ip)
    except OSError:
        pass
    out = []
    for ip in found:
        if ip and not ip.startswith('127.') and not ip.startswith('169.254.') and ip != '0.0.0.0':
            url = 'http://%s:%d' % (ip, port)
            if url not in out:
                out.append(url)
    return out


TAILWIND_URL = 'https://cdn.tailwindcss.com'


def fetch_tailwind(directory, url=None, timeout=12):
    """Download the game's styling (Tailwind) once so phones never need the internet.
    Returns (ok, message)."""
    url = url or os.environ.get('TAILWIND_URL') or TAILWIND_URL
    out = os.path.join(directory, 'vendor', 'tailwind.js')
    try:
        if os.path.isfile(out) and os.path.getsize(out) > 50000:
            return True, 'cached'
    except OSError:
        pass
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'imposter-lan'})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = r.read()
        if len(data) < 50000 or b'tailwind' not in data[:400000].lower():
            return False, 'the download was not the expected file'
        os.makedirs(os.path.dirname(out), exist_ok=True)
        tmp = out + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, out)
        return True, 'downloaded'
    except Exception as e:  # no internet, blocked, timeout...
        return False, str(e)


class Lan:
    """All shared state. Every access goes through the lock."""

    def __init__(self, host_key, quiet=False, max_players=16, heartbeat=15.0, takeover=20.0):
        self.lock = threading.RLock()
        self.host_key = host_key
        self.quiet = quiet
        self.max_players = max_players
        self.heartbeat = heartbeat
        self.takeover = takeover
        self.phase = 'lobby'
        self.locked = False
        self.pub = None
        self.clients = {}
        self.next_id = 1
        self.host_id = None
        self.port = 0

    # ---- helpers (call with the lock held) ----
    def lobby_payload(self):
        players = [
            {'id': c['id'], 'name': c['name'], 'online': c['online'], 'ready': c['ready'], 'isHost': c['isHost']}
            for c in self.clients.values() if c['playing']
        ]
        host = self.clients.get(self.host_id) if self.host_id else None
        return {'players': players, 'phase': self.phase, 'locked': self.locked,
                'hostOnline': bool(host and host['online']), 'hostId': self.host_id}

    @staticmethod
    def public_you(c):
        return {'id': c['id'], 'name': c['name'], 'isHost': c['isHost'], 'playing': c['playing']}

    def send(self, c, event, data):
        if c and c.get('q') is not None:
            c['q'].put('event: %s\ndata: %s\n\n' % (event, json.dumps(data)))

    def broadcast(self, event, data):
        for c in list(self.clients.values()):
            self.send(c, event, data)

    def broadcast_lobby(self):
        self.broadcast('lobby', self.lobby_payload())

    def auth(self, body):
        try:
            c = self.clients.get(int(body.get('id')))
        except (TypeError, ValueError):
            return None
        tok = body.get('token')
        if c and isinstance(tok, str) and secrets.compare_digest(c['token'], tok):
            return c
        return None

    def end_stream(self, c):
        q = c.get('q')
        if q is not None:
            q.put(None)  # tells the stream thread to stop


LAN = None


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'
    server_version = 'ImposterLAN'

    def log_message(self, fmt, *args):  # keep the console clean
        pass

    # ---- plumbing ----
    def is_loopback(self):
        a = self.client_address[0]
        return a in ('127.0.0.1', '::1') or a.startswith('::ffff:127.')

    def peer_closed(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            if readable:
                return self.connection.recv(1, socket.MSG_PEEK) == b''
        except (OSError, ValueError):
            return True
        return False

    def send_json(self, code, obj):
        body = json.dumps(obj).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def read_json(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length > MAX_BODY:
            self.send_json(413, {'error': 'Too big'})
            return None
        raw = self.rfile.read(length) if length else b''
        try:
            body = json.loads(raw.decode('utf-8')) if raw else {}
        except (ValueError, UnicodeDecodeError):
            self.send_json(400, {'error': 'Bad JSON'})
            return None
        if not isinstance(body, dict):
            self.send_json(400, {'error': 'Bad JSON'})
            return None
        return body

    # ---- routes ----
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == '/api/info':
            return self.handle_info()
        if url.path == '/api/events':
            return self.handle_events(parse_qs(url.query))
        return self.serve_static(url.path)

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        routes = {'/api/join': self.handle_join, '/api/host': self.handle_host,
                  '/api/ready': self.handle_ready, '/api/leave': self.handle_leave}
        fn = routes.get(path)
        if not fn:
            self.send_response(405)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        body = self.read_json()
        if body is not None:
            fn(body)

    def serve_static(self, path):
        rel = STATIC_FILES.get(path)
        full = os.path.join(LAN.dir, rel) if rel else None
        if not rel or not os.path.isfile(full):
            self.send_response(404)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', '9')
            self.end_headers()
            self.wfile.write(b'Not found')
            return
        with open(full, 'rb') as f:
            data = f.read()
        self.send_response(200)
        self.send_header('Content-Type', MIME.get(os.path.splitext(rel)[1], 'application/octet-stream'))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def handle_info(self):
        with LAN.lock:
            info = {'app': 'imposter-lan', 'protocol': 1, 'mode': 'lan', 'phase': LAN.phase, 'locked': LAN.locked,
                    'players': len(LAN.lobby_payload()['players']), 'hostClaimed': bool(LAN.host_id),
                    'port': LAN.port, 'addresses': lan_addresses(LAN.port), 'isLocal': self.is_loopback()}
        self.send_json(200, info)

    def handle_join(self, body):
        with LAN.lock:
            existing = LAN.auth(body)
            if existing:
                return self.send_json(200, Lan.public_you(existing))

            hk = body.get('hostKey')
            wants_host = (isinstance(hk, str) and secrets.compare_digest(hk, LAN.host_key)) or \
                         (body.get('local') is True and self.is_loopback())
            playing = body.get('playing') is not False
            name = clean_name(body.get('name'))
            if not name and wants_host and not playing:
                name = 'Host'
            if not name:
                return self.send_json(400, {'error': 'Type a name first.'})

            if not wants_host and (LAN.phase != 'lobby' or LAN.locked):
                return self.send_json(403, {'error': 'This game already started. Ask the host to open a new lobby.'})
            if playing and sum(1 for c in LAN.clients.values() if c['playing']) >= LAN.max_players:
                return self.send_json(403, {'error': 'The lobby is full.'})

            clash = next((c for c in LAN.clients.values() if c['name'].lower() == name.lower()), None)
            if clash:
                if LAN.phase == 'lobby' and not clash['online'] and not clash['isHost'] \
                        and time.time() - clash['lastSeen'] > LAN.takeover:
                    LAN.clients.pop(clash['id'], None)
                else:
                    return self.send_json(409, {'error': 'That name is taken. Try another.'})

            if wants_host and LAN.host_id:
                old = LAN.clients.get(LAN.host_id)
                if old:
                    if old['playing']:
                        old['isHost'] = False
                    else:
                        LAN.send(old, 'kicked', {'reason': 'host-replaced'})
                        LAN.end_stream(old)
                        LAN.clients.pop(old['id'], None)

            c = {'id': LAN.next_id, 'token': secrets.token_hex(12), 'name': name, 'isHost': wants_host,
                 'playing': playing, 'online': False, 'ready': False, 'q': None, 'priv': None,
                 'lastSeen': time.time()}
            LAN.next_id += 1
            LAN.clients[c['id']] = c
            if wants_host:
                LAN.host_id = c['id']
            out = Lan.public_you(c)
            out['token'] = c['token']
            self.send_json(200, out)
            LAN.broadcast_lobby()

    def handle_events(self, qs):
        with LAN.lock:
            c = LAN.auth({'id': (qs.get('id') or [None])[0], 'token': (qs.get('token') or [None])[0]})
            if not c:
                return self.send_json(401, {'error': 'Unknown player. Join again.'})
            if c.get('q') is not None:
                LAN.end_stream(c)
            q = queue.Queue()
            c['q'] = q
            c['online'] = True
            c['lastSeen'] = time.time()
            LAN.send(c, 'hello', {'you': Lan.public_you(c), 'lobby': LAN.lobby_payload(), 'pub': LAN.pub, 'priv': c['priv']})
            LAN.broadcast_lobby()

        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache, no-transform')
        self.send_header('Connection', 'close')
        self.end_headers()
        try:
            self.wfile.write(b'retry: 2000\n\n')
            self.wfile.flush()
            last_beat = time.time()
            while True:
                try:
                    item = q.get(timeout=0.25)
                except queue.Empty:
                    item = None
                    if self.peer_closed():      # the phone went away: notice right now, not at the next ping
                        break
                    if time.time() - last_beat < LAN.heartbeat:
                        continue
                    item = ': ping\n\n'
                else:
                    if item is None:
                        break
                self.wfile.write(item.encode('utf-8'))
                self.wfile.flush()
                last_beat = time.time()
        except (OSError, ValueError):
            pass
        finally:
            with LAN.lock:
                if c.get('q') is q:
                    c['q'] = None
                    c['online'] = False
                    c['lastSeen'] = time.time()
                    LAN.broadcast_lobby()

    def handle_host(self, body):
        with LAN.lock:
            c = LAN.auth(body)
            if not c:
                return self.send_json(401, {'error': 'Unknown player.'})
            if not c['isHost']:
                return self.send_json(403, {'error': 'Only the host can do that.'})
            op = body.get('op')

            if op == 'pub':
                LAN.pub = body.get('data')
                LAN.broadcast('pub', LAN.pub)
            elif op == 'priv':
                m = body.get('map') if isinstance(body.get('map'), dict) else {}
                for k, v in m.items():
                    try:
                        t = LAN.clients.get(int(k))
                    except ValueError:
                        t = None
                    if t:
                        t['priv'] = v
                        LAN.send(t, 'priv', v)
            elif op == 'phase':
                if body.get('phase') in ('lobby', 'playing'):
                    LAN.phase = body['phase']
                if isinstance(body.get('locked'), bool):
                    LAN.locked = body['locked']
                LAN.broadcast_lobby()
            elif op == 'self':
                if isinstance(body.get('name'), str):
                    nm = clean_name(body['name'])
                    if not nm:
                        return self.send_json(400, {'error': 'Type a name first.'})
                    if any(x['id'] != c['id'] and x['name'].lower() == nm.lower() for x in LAN.clients.values()):
                        return self.send_json(409, {'error': 'That name is taken. Try another.'})
                    c['name'] = nm
                if isinstance(body.get('playing'), bool):
                    if body['playing'] and not c['playing'] and \
                            sum(1 for x in LAN.clients.values() if x['playing']) >= LAN.max_players:
                        return self.send_json(403, {'error': 'The lobby is full.'})
                    c['playing'] = body['playing']
                LAN.broadcast_lobby()
                return self.send_json(200, {'ok': True, 'name': c['name'], 'playing': c['playing']})
            elif op == 'kick':
                try:
                    t = LAN.clients.get(int(body.get('targetId')))
                except (TypeError, ValueError):
                    t = None
                if t and not t['isHost']:
                    LAN.send(t, 'kicked', {'reason': 'removed'})
                    LAN.end_stream(t)
                    LAN.clients.pop(t['id'], None)
                    LAN.broadcast_lobby()
            elif op == 'reset':
                again = body.get('playing') is True
                LAN.pub = None
                LAN.phase = 'playing' if again else 'lobby'
                LAN.locked = again
                for x in LAN.clients.values():
                    x['priv'] = None
                    x['ready'] = False
                LAN.broadcast('reset', {})
                LAN.broadcast_lobby()
            else:
                return self.send_json(400, {'error': 'Unknown action.'})
            self.send_json(200, {'ok': True})

    def handle_ready(self, body):
        with LAN.lock:
            c = LAN.auth(body)
            if not c:
                return self.send_json(401, {'error': 'Unknown player.'})
            c['ready'] = body.get('ready') is not False
            LAN.broadcast_lobby()
        self.send_json(200, {'ok': True})

    def handle_leave(self, body):
        with LAN.lock:
            c = LAN.auth(body)
            if c:
                LAN.end_stream(c)
                LAN.clients.pop(c['id'], None)
                if LAN.host_id == c['id']:
                    LAN.host_id = None
                LAN.broadcast_lobby()
        self.send_json(200, {'ok': True})


def main():
    global LAN
    ap = argparse.ArgumentParser(description='Imposter LAN host')
    ap.add_argument('--port', type=int, default=int(os.environ.get('PORT', 8080)))
    ap.add_argument('--key', default=os.environ.get('HOST_KEY', ''))
    ap.add_argument('--dir', default=HERE)
    ap.add_argument('--quiet', action='store_true')
    ap.add_argument('--bind', default='0.0.0.0')
    ap.add_argument('--heartbeat-ms', type=int, default=15000)
    ap.add_argument('--takeover-ms', type=int, default=20000)
    args = ap.parse_args()

    LAN = Lan((args.key or make_key()).upper(), quiet=args.quiet, heartbeat=args.heartbeat_ms / 1000.0,
              takeover=args.takeover_ms / 1000.0)
    LAN.dir = args.dir

    server = None
    port = args.port
    for attempt in range(11):
        try:
            server = ThreadingHTTPServer((args.bind, port), Handler)
            break
        except OSError:
            if port == 0 or attempt == 10:
                raise
            port += 1
    server.daemon_threads = True
    LAN.port = server.server_address[1]

    if not args.quiet:
        addrs = lan_addresses(LAN.port) or ['http://localhost:%d' % LAN.port]
        line = '-' * 58
        print('\n' + line)
        print('  Imposter LAN server is running!')
        print(line)
        print('\n  1) HOST (you): open this on the device you will play on')
        for a in addrs:
            print('       %s/?host=%s' % (a, LAN.host_key))
        print('\n  2) FRIENDS: open this on their phones (same Wi-Fi)')
        for a in addrs:
            print('       %s/' % a)
        if not lan_addresses(LAN.port):
            print('\n  No network found. Connect to Wi-Fi or turn on a hotspot, then run this again.')
        print('\n  Host key: %s   (keep it to yourself)' % LAN.host_key)
        print('  Stop with Ctrl+C.\n' + line + '\n')
        def download_styles():          # in the background, so the server is usable immediately
            have = os.path.isfile(os.path.join(args.dir, 'vendor', 'tailwind.js'))
            if not have:
                print('  Downloading the game styling for offline use (one time)...')
                sys.stdout.flush()
            ok, msg = fetch_tailwind(args.dir)
            if ok and msg != 'cached':
                print('  Done. The game now works without internet.\n')
            elif not ok:
                print('  Could not download it (%s). Phones will need internet for the game styling.\n'
                      '  Connect this device to the internet once and start the server again to fix that.\n' % msg)
            sys.stdout.flush()
        threading.Thread(target=download_styles, daemon=True).start()
    else:
        print('READY %d' % LAN.port, flush=True)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
