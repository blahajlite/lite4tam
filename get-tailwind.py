#!/usr/bin/env python3
"""Downloads the game's styling file (Tailwind) so the game works with NO internet.

    python3 get-tailwind.py                -> saves ./vendor/tailwind.js  (next to index.html)
    python3 get-tailwind.py some/folder    -> saves some/folder/vendor/tailwind.js

Run it once on a device that has internet. (server.js / server.py do this by themselves too.)
"""
import os
import sys
import urllib.request

URL = os.environ.get('TAILWIND_URL') or 'https://cdn.tailwindcss.com'
folder = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__)))
out = os.path.join(folder, 'vendor', 'tailwind.js')

try:
    req = urllib.request.Request(URL, headers={'User-Agent': 'imposter-setup'})
    with urllib.request.urlopen(req, timeout=20) as r:
        data = r.read()
    if len(data) < 50000 or b'tailwind' not in data[:400000].lower():
        raise ValueError('the download was not the expected file')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'wb') as f:
        f.write(data)
    print('Saved %s (%d KB). The game can now run without internet.' % (out, len(data) // 1024))
except Exception as e:
    print('Could not download the styling file: %s\nCheck your internet connection and try again.' % e)
    sys.exit(1)
