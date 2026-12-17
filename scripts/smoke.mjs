// Headless smoke test through the DevTools protocol.
//
//   node scripts/smoke.mjs [--url http://localhost:8080/?file=samples/tricky.pdf]
//                          [--chrome <path>] [--wait 8000]
//
// Chrome's `--virtual-time-budget` suspends workers, so this drives a real
// headless instance over CDP instead: it collects console errors, waits, then
// reports the reader's own state (page count, render path, status line).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const url = arg('url', 'http://localhost:8080/?file=samples/tricky.pdf');
const waitMs = Number(arg('wait', 8000));
const act = arg('act', '');
const actFile = arg('act-file', '');
const saveBytes = arg('save-bytes', '');
const screenshot = arg('screenshot', '');
const extraArgs = args.reduce((all, value, index) => {
  if (value === '--chrome-arg' && args[index + 1]) {
    all.push(args[index + 1]);
  }
  return all;
}, []);
const chromePath = arg(
  'chrome',
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].find((path) => existsSync(path)),
);
if (!chromePath) {
  console.error('no Chrome/Edge found; pass --chrome <path>');
  process.exit(2);
}

const port = 9333 + (process.pid % 200);
const chrome = spawn(chromePath, [
  '--headless=new',
  '--no-sandbox',
  '--no-first-run',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  `--remote-debugging-port=${port}`,
  ...extraArgs,
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function endpoint(path) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      if (response.ok) {
        return response.json();
      }
    } catch {
      // not up yet
    }
    await sleep(200);
  }
  throw new Error('devtools endpoint never came up');
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.sessionId = null;
    this.events = [];
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
  }

  send(method, params = {}, sessionId = this.sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    this.socket.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

let exitCode = 1;
try {
  const version = await endpoint('/json/version');
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const cdp = new Cdp(socket);

  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  cdp.sessionId = sessionId;
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await sleep(waitMs);

  const expression = actFile ? readFileSync(actFile, 'utf8') : act;
  if (expression) {
    const outcome = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (outcome.exceptionDetails) {
      const detail = outcome.exceptionDetails;
      console.error(
        `act failed: ${detail.exception?.description || detail.text || 'unknown error'}`,
      );
    } else if (outcome.result?.value !== undefined) {
      console.error(`act -> ${JSON.stringify(outcome.result.value)}`);
    }
    await sleep(2000);
  }

  const { result } = await cdp.send('Runtime.evaluate', {
    expression: `JSON.stringify({
      title: document.title,
      pages: document.querySelectorAll('.page').length,
      canvases: document.querySelectorAll('.page canvas').length,
      textSpans: document.querySelectorAll('.text-layer span').length,
      renderer: document.getElementById('renderer')?.textContent || '',
      rendererFlag: document.documentElement.dataset.renderer || '',
      status: document.getElementById('status')?.textContent || '',
      count: document.getElementById('count')?.textContent || '',
      thumbnails: document.querySelectorAll('#thumbs canvas').length,
      hits: document.getElementById('hits')?.textContent || '',
      hitBoxes: document.querySelectorAll('.hit-layer .hit').length,
      outlineRows: document.querySelectorAll('#outline .row').length,
      reader: window.__reader?.report?.() || null,
    })`,
    returnByValue: true,
  });
  const state = JSON.parse(result.value);

  if (screenshot) {
    await cdp.send('Page.enable');
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(screenshot, Buffer.from(shot.data, 'base64'));
    console.log(`screenshot -> ${screenshot}`);
  }

  if (saveBytes) {
    const { result: encoded } = await cdp.send('Runtime.evaluate', {
      expression: 'window.__reader?.bytes?.() || ""',
      returnByValue: true,
    });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(saveBytes, Buffer.from(encoded.value || '', 'base64'));
    console.log(`saved-bytes -> ${saveBytes}`);
  }

  const problems = cdp.events
    .filter((event) => event.method === 'Log.entryAdded' && event.params.entry.level === 'error')
    .map((event) => event.params.entry.text);
  const exceptions = cdp.events
    .filter((event) => event.method === 'Runtime.exceptionThrown')
    .map((event) => event.params.exceptionDetails.exception?.description || event.params.exceptionDetails.text);
  const consoleErrors = cdp.events
    .filter((event) => event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error')
    .map((event) => event.params.args.map((a) => a.value ?? a.description ?? '').join(' '));

  console.log(JSON.stringify(state, null, 2));
  for (const line of [...problems, ...exceptions, ...consoleErrors]) {
    console.log(`error: ${line.split('\n')[0]}`);
  }

  exitCode = state.pages > 0 && state.canvases > 0 ? 0 : 1;
  await cdp.send('Target.closeTarget', { targetId });
  socket.close();
} catch (error) {
  console.error(`smoke failed: ${error.message}`);
} finally {
  chrome.kill();
}
process.exit(exitCode);
