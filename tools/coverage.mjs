#!/usr/bin/env node
// Measures what the phone-sensor demo runs in a real browser.
//
//     node tools/coverage.mjs
//
// slides/slide_9_sensor.html is the only page in this repository that loads
// slide_11_phone_mic.js and slide_13_phone_camera.js. It asks for the camera and
// the microphone and streams both to the laptop over a WebSocket, so the harness
// serves the repository at /pythonid/, gives Chrome a fake camera and microphone,
// and replaces the page's WebSocket with a stub that records what was sent and
// can answer, which is the only way to reach the send-and-answer path without a
// laptop on the other end. It then presses the page's own Start button.
//
// Prints the ranges V8 executed per script. Exits non-zero when a check fails, so
// a run that breaks the demo is red.
//
// Needs Node 22 or newer (the CDP client is the global WebSocket) and a
// Chrome/Chromium binary (CHROME_PATH overrides the search).

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { collect } = require('./v8-coverage.cjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = '/pythonid/';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const server = createServer(async (request, response) => {
  let path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname));
  if (!path.startsWith(PREFIX)) {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  path = path.slice(PREFIX.length - 1);
  if (path === '/' || path.endsWith('/')) path += 'index.html';
  const file = join(ROOT, path);
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end('not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}${PREFIX}`;

// The laptop end of the demo. Sockets are recorded by the path they asked for, so
// the harness can answer the camera socket the way the laptop would and see what
// the page sent back.
const STUB = `(() => {
  window.__sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 1;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      window.__sockets.push(this);
      setTimeout(() => { if (this.onopen) this.onopen(); }, 50);
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
  }
  window.WebSocket = FakeSocket;
})();`;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

let result;
try {
  result = await collect({
    url: `${base}slides/slide_9_sensor.html`,
    settleMs: 300,
    chromeArgs: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
    beforeNavigate: async ({ cdp, sessionId }) => {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB, runImmediately: true }, sessionId);
    },
    setup: async ({ cdp, sessionId }) => {
      const started = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            document.getElementById("start").click();
            await new Promise((r) => setTimeout(r, 1500));
            return JSON.stringify({
              state: document.getElementById("state").textContent,
              mic: document.getElementById("mic").textContent,
              camera: document.getElementById("camera").textContent,
              disabled: document.getElementById("start").disabled,
              sockets: window.__sockets.map((s) => [s.url.replace(/^ws:\\/\\/[^/]+/, ""), s.sent.length]),
            });
          })()`
        )
      );
      check('the demo starts without an error', !/^Error/.test(started.state), JSON.stringify(started.state));
      check('both streams opened a socket', started.sockets.length === 2, JSON.stringify(started.sockets));
      check('the microphone level is being reported', /mic level/.test(started.mic), JSON.stringify(started.mic));
      check('the page disables its own start button once running', started.disabled === true, String(started.disabled));

      const answered = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            const cam = window.__sockets.find((s) => s.url.endsWith("/camera"));
            if (!cam) return JSON.stringify({ok: false});
            cam.onmessage({data: "hello from the laptop"});
            await new Promise((r) => setTimeout(r, 800));
            return JSON.stringify({
              ok: true,
              camera: document.getElementById("camera").textContent,
              sends: cam.sent.length,
              blob: cam.sent.some((d) => d && d.size !== undefined),
            });
          })()`
        )
      );
      check(
        'the camera answer is shown and a frame is sent back',
        answered.ok && /hello from the laptop/.test(answered.camera) && answered.sends > 0 && answered.blob,
        JSON.stringify(answered)
      );

      const closed = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            const mic = window.__sockets.find((s) => s.url.endsWith("/audio"));
            mic.close();
            await new Promise((r) => setTimeout(r, 100));
            return JSON.stringify({state: document.getElementById("state").textContent});
          })()`
        )
      );
      check('losing the laptop says so', /Disconnected/.test(closed.state), JSON.stringify(closed));
    },
  });
} finally {
  server.close();
}

for (const { name, ok, detail } of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: got ' + detail}`);
}

const totals = new Map();
for (const entry of result.scripts) {
  if (!entry.url) continue;
  let covered = 0;
  let total = 0;
  for (const fn of entry.functions) {
    for (const range of fn.ranges) {
      total += 1;
      if (range.count > 0) covered += 1;
    }
  }
  const previous = totals.get(entry.url) || { covered: 0, total: 0 };
  totals.set(entry.url, { covered: previous.covered + covered, total: previous.total + total });
}
const files = [...totals.entries()]
  .map(([url, counts]) => ({ url, ...counts }))
  .sort((a, b) => a.url.localeCompare(b.url));
const covered = files.reduce((n, f) => n + f.covered, 0);
const total = files.reduce((n, f) => n + f.total, 0);
console.log(`browser coverage (pythonid-10-2026): ${files.length} scripts, ranges ${covered}/${total}`);
for (const f of files) console.log(`  ${new URL(f.url).pathname} ${f.covered}/${f.total}`);
for (const error of result.consoleErrors) console.error(`page error: ${error}`);

process.exit(checks.every((c) => c.ok) ? 0 : 1);
