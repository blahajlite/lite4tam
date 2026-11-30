#!/usr/bin/env node
/*
 * Downloads the game's styling file (Tailwind) so the game works with NO internet.
 *   node get-tailwind.js                 -> saves ./vendor/tailwind.js  (next to index.html)
 *   node get-tailwind.js some/folder     -> saves some/folder/vendor/tailwind.js
 * Run it once on a device that has internet. (server.js / server.py do this by themselves too.)
 */
'use strict';
const fs = require('fs'), path = require('path'), http = require('http'), https = require('https');
const URL_ = process.env.TAILWIND_URL || 'https://cdn.tailwindcss.com';
const dir = path.resolve(process.argv[2] || __dirname);
const out = path.join(dir, 'vendor', 'tailwind.js');

function get(url, redirects) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'imposter-setup' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) { res.resume(); return resolve(get(new URL(res.headers.location, url).href, redirects - 1)); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(20000, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

get(URL_, 5).then(buf => {
  if (buf.length < 50000 || !/tailwind/i.test(buf.toString('utf8', 0, Math.min(buf.length, 400000)))) throw new Error('the download was not the expected file');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  console.log('Saved ' + out + ' (' + Math.round(buf.length / 1024) + ' KB). The game can now run without internet.');
}).catch(e => { console.error('Could not download the styling file: ' + e.message + '\nCheck your internet connection and try again.'); process.exit(1); });
