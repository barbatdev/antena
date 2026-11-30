import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { windowsHeldEnvironment } from '../src/held-recovery-windows.mjs';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 30_000 };
const script = fileURLToPath(new URL('../src/cursor-logger.ps1', import.meta.url));

async function runLogger(t, { badFolder = false } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'antena-cursor-windows-'));
  const folder = path.join(scratch, 'Cursor ñ');
  let child, closed, stderr = '', stdout = '', stdinError;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      if (closed) await closed;
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });
  if (badFolder) await writeFile(folder, 'not a directory');
  const systemRoot = process.env.SystemRoot;
  child = spawn(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Control', '-Carpeta', folder],
    { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...windowsHeldEnvironment({ systemRoot, tempDir: scratch }) } });
  closed = new Promise(resolve => {
    let error;
    child.on('error', err => { error = err.message; });
    child.once('close', (code, signal) => resolve({ code, signal, error }));
  });
  child.stdin.on('error', error => { stdinError = error; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const ready = async () => {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: t.signal }),
      closed.then(result => assert.fail('exited before ready: ' + JSON.stringify(result) + '\n' + stderr)),
    ]);
    const { file } = JSON.parse(line);
    assert.deepEqual(JSON.parse(line), { ready: true, file });
    assert.equal(path.dirname(file).toLowerCase(), folder.toLowerCase());
    assert.match(path.basename(file), /^cursor-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.jsonl$/);
    return { file, line };
  };
  const finished = async () => ({ ...await closed, stdout, stderr, stdinError });
  return { child, folder, ready, finished };
}

async function assertLog(f, { file, line }, { heartbeat }) {
  assert.deepEqual(await f.finished(), { code: 0, signal: null, error: undefined,
    stdout: line + '\r\n', stderr: '', stdinError: undefined });
  const raw = await readFile(file, 'utf8');
  assert.ok(raw.endsWith('\r\n'));
  const [header, ...events] = raw.slice(0, -2).split('\r\n').map(JSON.parse);
  assert.deepEqual(Object.keys(header), ['type', 'version', 'start_utc', 'host', 'monitors', 'virtual_screen']);
  assert.equal(header.type, 'header');
  assert.equal(header.version, 1);
  assert.match(header.start_utc, /Z$/);
  assert.equal(typeof header.host, 'string');
  assert.ok(Array.isArray(header.monitors));
  const checkRect = ({ x, y, width, height }) => assert.ok([x, y, width, height].every(Number.isInteger));
  checkRect(header.virtual_screen);
  for (const monitor of header.monitors) {
    checkRect(monitor);
    assert.equal(typeof monitor.device, 'string');
    assert.equal(typeof monitor.primary, 'boolean');
  }
  if (heartbeat) assert.ok(events.some(event => event.type === 'latido'));
  assert.equal(events.filter(event => event.type === 'marca').length, 1);
  assert.equal(events.filter(event => event.type === 'fin').length, 1);
  assert.equal(events.at(-1)?.type, 'fin');
  let previous = 0;
  for (const event of events) {
    assert.ok(Number.isInteger(event.elapsed_ms) && event.elapsed_ms >= previous);
    previous = event.elapsed_ms;
    assert.equal(event.utc_ms, Date.parse(header.start_utc) + event.elapsed_ms);
    const fields = ['type', 'elapsed_ms', 'utc_ms'];
    if (event.type === 'pos' || event.type === 'clic') {
      fields.push('x', 'y');
      assert.ok(Number.isInteger(event.x) && Number.isInteger(event.y));
    } else assert.ok(['marca', 'latido', 'fin'].includes(event.type));
    if (event.type === 'clic') {
      fields.push('button', 'state');
      assert.ok(['left', 'right', 'middle'].includes(event.button));
      assert.ok(['down', 'up'].includes(event.state));
    }
    assert.deepEqual(Object.keys(event), fields);
  }
}

test('hidden PowerShell acknowledges ready and writes v1 marks, heartbeats and fin', windowsOnly, async t => {
  const f = await runLogger(t), ready = await f.ready();
  f.child.stdin.write('marca\n');
  await delay(1500, undefined, { signal: t.signal });
  f.child.stdin.write('fin\n');
  await assertLog(f, ready, { heartbeat: true });
});

test('EOF on stdin preserves pending marks and stops the hidden logger with fin', windowsOnly, async t => {
  const f = await runLogger(t), ready = await f.ready();
  f.child.stdin.end('marca\n');
  await assertLog(f, ready, { heartbeat: false });
});

test('a startup error writes only to stderr and exits nonzero', windowsOnly, async t => {
  const f = await runLogger(t, { badFolder: true });
  const { code, signal, error, stdout, stderr, stdinError } = await f.finished();
  assert.equal(code, 1);
  assert.equal(signal, null);
  assert.equal(error, undefined);
  assert.equal(stdinError, undefined);
  assert.equal(stdout, '');
  assert.notEqual(stderr.trim(), '');
  assert.equal(await readFile(f.folder, 'utf8'), 'not a directory');
});
