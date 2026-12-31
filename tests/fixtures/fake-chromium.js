/* A stand-in for Chromium: enough of its command line, stderr and devtools
 * socket for tests/browser.js to launch it, and nothing else. FAKE_MODE picks
 * how it misbehaves. Used by tests/test-browser-profile.js. */
'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const mode = process.env.FAKE_MODE || 'normal';
const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).split('=')[1];

setTimeout(() => process.exit(9), 60000).unref(); // never outlive a broken test
fs.mkdirSync(path.join(profile, 'Default'));
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), '{}');

process.on('SIGTERM', () => {
  if (mode === 'ignore-term') return;
  // Like the real one, keep writing to the profile while shutting down.
  setTimeout(() => {
    fs.writeFileSync(path.join(profile, 'Default', 'late-write'), 'x');
    process.exit(0);
  }, 200);
});

if (mode === 'exit-early') {
  process.stderr.write(`cannot lock ${profile}/SingletonLock\n`
    + 'proxy http://synthetic-user:synthetic-pass@127.0.0.1:1/ refused\n', () => process.exit(7));
} else if (mode === 'no-endpoint') {
  process.stderr.write(`still starting in ${profile}\n`);
  setInterval(() => {}, 1000);
} else {
  if (mode === 'helper-holds-stderr') {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    if (mode === 'refuse-socket') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const accept = crypto.createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
      + `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  server.listen(0, '127.0.0.1', () => {
    process.stderr.write(`DevTools listening on ws://127.0.0.1:${server.address().port}/devtools/browser/fake\n`);
  });
}
