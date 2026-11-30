import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { windowsHeldEnvironment } from '../src/held-recovery-windows.mjs';

const windowsOnly = {
  skip: process.platform !== 'win32' ? 'Requires Windows PowerShell 5.1 with piped standard streams' : false,
  timeout: 120_000,
};
const script = fileURLToPath(new URL('../src/cursor-logger.ps1', import.meta.url));

async function runLogger(t, { badFolder = false } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'antena-cursor-windows-'));
  const folder = path.join(scratch, 'Cursor ñ');
  let child, closed, stderr = '', stdout = '', stdinError;
  const diagnostics = () => JSON.stringify({
    code: child.exitCode, signal: child.signalCode, stdout, stderr, stdinError: stdinError?.message,
  });
  const within = async (step, ms, work) => {
    const controller = new AbortController();
    try {
      return await Promise.race([
        work(controller.signal),
        delay(ms, undefined, { signal: controller.signal })
          .then(() => assert.fail(`${step} timed out after ${ms}ms: ${diagnostics()}`)),
      ]);
    } finally { controller.abort(); }
  };
  t.after(async () => {
    try {
      if (child) {
        child.stdin.end();
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
        await within('teardown close', 3_000, () => closed);
      }
    } finally {
      child?.stdin.destroy();
      child?.stdout.destroy();
      child?.stderr.destroy();
      await rm(scratch, { recursive: true, force: true });
    }
  });
  if (badFolder) await writeFile(folder, 'not a directory');
  const systemRoot = process.env.SystemRoot;
  child = spawn(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'None',
      '-File', script, '-Control', '-Carpeta', folder],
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
  const nextLine = async (step, ms) => {
    const [line] = await within(step, ms, signal => Promise.race([
      once(lines, 'line', { signal }),
      closed.then(result => assert.fail('exited before ' + step + ': ' + JSON.stringify(result) + '\n' + stderr)),
    ]));
    return line;
  };
  const standby = async () => {
    const line = await nextLine('standby line', 90_000);
    assert.equal(line, '{"standby":true}');
    return line;
  };
  const ready = async () => {
    const line = await nextLine('ready line', 12_000);
    const reply = JSON.parse(line);
    const { file } = reply;
    assert.deepEqual(reply, { ready: true, file });
    assert.equal(path.dirname(file).toLowerCase(), folder.toLowerCase());
    assert.match(path.basename(file), /^cursor-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.jsonl$/);
    return { file, line };
  };
  const waitForActivity = file => within('flushed marca and latido', 6_000, async signal => {
    for (;;) {
      const raw = await readFile(file, { encoding: 'utf8', signal });
      if (['marca', 'latido'].every(type => raw.includes(`\r\n{"type":"${type}",`))) return;
      await delay(50, undefined, { signal });
    }
  });
  const finished = async () => ({ ...await within('process close', 6_000, () => closed), stdout, stderr, stdinError });
  return { child, folder, standby, ready, waitForActivity, finished };
}

async function assertLog(f, standby, { file, line }, { heartbeat }) {
  assert.deepEqual(await f.finished(), { code: 0, signal: null, error: undefined,
    stdout: standby + '\r\n' + line + '\r\n', stderr: '', stdinError: undefined });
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

test('hidden PowerShell waits for start, then writes v1 marks, heartbeats and fin', windowsOnly, async t => {
  const f = await runLogger(t), standby = await f.standby();
  await assert.rejects(access(f.folder), { code: 'ENOENT' });
  const waiting = f.ready();
  f.child.stdin.write('start\n');
  const ready = await waiting;
  f.child.stdin.write('marca\n');
  await f.waitForActivity(ready.file);
  f.child.stdin.write('fin\n');
  await assertLog(f, standby, ready, { heartbeat: true });
});

test('start and marca in the same write preserve the mark and fin on EOF', windowsOnly, async t => {
  const f = await runLogger(t), standby = await f.standby();
  const waiting = f.ready();
  f.child.stdin.end('start\nmarca\n');
  await assertLog(f, standby, await waiting, { heartbeat: false });
});

for (const stop of ['EOF', 'fin']) {
  test(stop + ' in standby exits cleanly without creating the destination', windowsOnly, async t => {
    const f = await runLogger(t), standby = await f.standby();
    if (stop === 'EOF') f.child.stdin.end();
    else f.child.stdin.write('fin\n');
    assert.deepEqual(await f.finished(), { code: 0, signal: null, error: undefined,
      stdout: standby + '\r\n', stderr: '', stdinError: undefined });
    await assert.rejects(access(f.folder), { code: 'ENOENT' });
  });
}

test('an invalid output folder fails only after start, with stderr and no ready line', windowsOnly, async t => {
  const f = await runLogger(t, { badFolder: true }), standby = await f.standby();
  assert.equal(await readFile(f.folder, 'utf8'), 'not a directory');
  // A start error must exit even if the input pipe is still open.
  f.child.stdin.write('start\n');
  const { code, signal, error, stdout, stderr, stdinError } = await f.finished();
  assert.equal(code, 1);
  assert.equal(signal, null);
  assert.equal(error, undefined);
  assert.equal(stdinError, undefined);
  assert.equal(stdout, standby + '\r\n');
  assert.notEqual(stderr.trim(), '');
  assert.equal(await readFile(f.folder, 'utf8'), 'not a directory');
});
