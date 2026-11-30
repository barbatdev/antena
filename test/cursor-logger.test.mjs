import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';

const systemRoot = 'C:\\Windows';
const tempDir = 'C:\\Temp';
const userProfile = 'C:\\Users\\Fixture';
const folder = 'D:\\Directos\\Zoom de Dani';
const file = folder + '\\cursor-2026-12-02_19-00-00.jsonl';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  input = '';
  kills = 0;
  exited = false;
  stdin = new Writable({ write: (chunk, _, done) => { this.input += chunk.toString(); done(); } });

  standby() { this.stdout.write('{"standby":true}\r\n'); }
  ready() { this.stdout.write(JSON.stringify({ ready: true, file }) + '\r\n'); }
  kill() { this.kills++; return true; }
  exit(code = 0, signal = null, drain = () => {}) {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code, signal);
    drain();
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, signal);
  }
}

async function fixture(t, { platform = 'win32', enabled, folder, spawnError } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'antena-cursor-test-'));
  const dataDir = path.join(root, 'data'), mediaDir = path.join(root, 'media'), calls = [];
  let app;
  t.after(async () => {
    try {
      if (!app) return;
      const cursorClose = app.closeCursorLogger();
      for (const { child } of calls) child?.exit();
      await cursorClose;
      await app.drainAutoSession();
      await app.session.flush();
      app.teleprompter.stop();
      app.viewers.stop();
      app.timers.stop();
      await app.program.quiesceClose();
      app.program.dispose();
      await app.closeHttp();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await mkdir(dataDir);
  const program = { autoSession: false };
  if (enabled !== undefined) program.cursorLogger = { enabled, folder };
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ program, access: { key: 'CURSOR_TEST_KEY' } }));
  app = await createApp({ dataDir, mediaDir, push: {}, log: () => {}, cursorLoggerOptions: {
    platform, systemRoot, tempDir, userProfile,
    spawn: (exe, args, options) => {
      if (spawnError) { calls.push({ exe, args, options }); throw spawnError; }
      const child = new FakeChild();
      calls.push({ exe, args, options, child });
      return child;
    },
  } });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, route, data) => {
    const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(4000) });
    return { status: res.status, body: await res.json() };
  };
  const report = (streaming, recording = false) => {
    if (streaming !== app.program.status.streaming) app.program.emit('streaming', streaming);
    app.program.setStatus({ state: 'conectado', streaming, streamingKnown: true, recording, recordingKnown: true });
  };
  const status = async () => {
    const res = await call('GET', '/api/status');
    assert.equal(res.status, 200);
    return res.body;
  };
  const onlyChild = () => {
    assert.equal(calls.length, 1, 'one logger should be spawned');
    return calls[0].child;
  };
  return { app, url, call, calls, report, status, onlyChild };
}

test('cursor logger defaults off and never starts on stream or recording events', async t => {
  const f = await fixture(t);
  assert.equal(f.calls.length, 0);
  f.report(true);
  f.report(true, true);
  f.report(false);
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await f.call('GET', '/api/config')).body.program.cursorLogger, { enabled: false, folder: '' });
  assert.deepEqual((await f.status()).cursorLogger, { state: 'apagado' });
});

test('enabled cursor logger reports unavailable and never spawns outside Windows', async t => {
  const f = await fixture(t, { enabled: true, platform: 'linux' });
  assert.equal(f.calls.length, 0);
  f.report(true, true);
  f.report(false);
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await f.status()).cursorLogger, { state: 'no disponible en este sistema' });
});

for (const output of ['', folder]) {
  test('prewarms one fixed hidden PowerShell process with ' + (output ? 'a configured folder' : 'the default folder'), async t => {
    const f = await fixture(t, { enabled: true, folder: output });
    const child = f.onlyChild(); // The saved opt-in starts PowerShell before any program event.
    assert.deepEqual((await f.status()).cursorLogger, { state: 'iniciando' });
    child.standby();
    f.report(false, true);
    assert.deepEqual((await f.status()).cursorLogger, { state: 'en espera' });
    assert.equal(child.input, '', 'recording without streaming must not open a file');
    f.report(true);
    f.report(true);
    f.onlyChild();
    assert.equal(child.input, 'start\n');
    const { exe, args, options } = f.calls[0];
    assert.equal(exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'None',
      '-File', fileURLToPath(new URL('../src/cursor-logger.ps1', import.meta.url)), '-Control', ...(output ? ['-Carpeta', output] : [])]);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.deepEqual(options.env, {
      SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: tempDir, TMP: tempDir,
      PATH: ['C:\\Windows\\System32', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319', 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319'].join(';'),
      PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
      ...(output ? {} : { USERPROFILE: userProfile }),
    });
  });
}

test('a complete ready line publishes the absolute output file through status and SSE', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  const res = await fetch(f.url + '/api/stream?client=panel', { signal: AbortSignal.timeout(4000) });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  try {
    const ready = JSON.stringify({ ready: true, file }) + '\r\n';
    child.stdout.write('{"stand');
    assert.deepEqual((await f.status()).cursorLogger, { state: 'iniciando' });
    child.stdout.write('by":true}\r\n' + ready.slice(0, 12));
    assert.deepEqual((await f.status()).cursorLogger, { state: 'iniciando' });
    child.stdout.write(ready.slice(12));
    const expected = { state: 'grabando', file };
    assert.deepEqual((await f.status()).cursorLogger, expected);
    const decoder = new TextDecoder();
    let frames = '';
    for (;;) {
      const end = frames.indexOf('\n\n');
      if (end >= 0) {
        const frame = frames.slice(0, end);
        frames = frames.slice(end + 2);
        if (frame.startsWith('event: status\n') && JSON.parse(frame.split('\ndata: ')[1]).cursorLogger?.file) {
          assert.deepEqual(JSON.parse(frame.split('\ndata: ')[1]).cursorLogger, expected);
          break;
        }
      } else {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        frames += decoder.decode(chunk.value, { stream: true });
      }
    }
    assert.equal(child.input, 'start\n');
  } finally { await reader.cancel(); }
});

test('only the first confirmed recording edge sends marca while ready', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  child.standby();
  child.ready();
  f.app.program.emit('session', { streaming: true, recording: true, tracks: [], scenes: [] });
  assert.equal(child.input, 'start\n');
  f.report(true, true);
  f.report(true, true);
  f.report(true, false);
  f.report(true, true);
  assert.equal(child.input, 'start\nmarca\n');
  assert.deepEqual((await f.status()).cursorLogger, { state: 'marca puesta', file });
});

test('recording already active when ready sends marca once', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(false, true); // No new recording edge after start.
  f.report(true, true);
  const child = f.onlyChild();
  assert.equal(child.input, 'start\n', 'queue start while PowerShell is compiling');
  child.standby();
  child.ready();
  f.report(true, true);
  child.ready();
  assert.equal(child.input, 'start\nmarca\n');
  assert.deepEqual((await f.status()).cursorLogger, { state: 'marca puesta', file });
});

test('a recording edge after start is retained while the file is still opening', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  f.report(true, true);
  f.report(true, false);
  child.standby();
  assert.equal(child.input, 'start\n');
  child.ready();
  assert.equal(child.input, 'start\nmarca\n');
  assert.deepEqual((await f.status()).cursorLogger, { state: 'marca puesta', file });
});

test('ending the stream sends fin once and prewarms again after exit, retaining the file', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  child.standby();
  child.ready();
  f.report(false);
  f.report(false);
  assert.equal(child.input, 'start\nfin\n');
  assert.equal(child.kills, 0);
  f.onlyChild();
  child.exit();
  assert.equal(f.calls.length, 2);
  const next = f.calls[1].child;
  assert.equal(next.input, '');
  assert.deepEqual((await f.status()).cursorLogger, { state: 'detenido', file });
  next.standby();
  assert.deepEqual((await f.status()).cursorLogger, { state: 'en espera', file });
});

test('a quick stop still keeps the ready file when stdout drains after process exit', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  f.report(false);
  assert.equal(child.input, 'start\nfin\n');
  child.exit(0, null, () => { child.standby(); child.ready(); });
  assert.equal(child.kills, 0);
  assert.deepEqual((await f.status()).cursorLogger, { state: 'detenido', file });
});

test('an unresponsive logger is killed only after the grace period', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  child.standby();
  child.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    f.report(false);
    assert.equal(child.input, 'start\nfin\n');
    t.mock.timers.tick(4000);
    assert.equal(child.kills, 0);
    t.mock.timers.tick(1000);
    assert.equal(child.kills, 1);
    f.report(true);
    assert.equal(f.calls.length, 1, 'do not overlap a child that has not exited');
    f.report(false);
  } finally { t.mock.timers.reset(); }
  child.exit(null, 'SIGTERM');
  assert.equal(f.calls.length, 2, 'prewarm only after the timed-out child is gone');
  assert.deepEqual((await f.status()).cursorLogger, { state: 'error: el registrador no se detuvo a tiempo', file });
});

test('application close sends fin and waits for the child without allowing a new logger', async t => {
  const f = await fixture(t, { enabled: true, folder });
  f.report(true);
  const child = f.onlyChild();
  child.standby();
  child.ready();
  let completed = false;
  const closing = f.app.closeHttp().then(() => { completed = true; });
  assert.equal(child.input, 'start\nfin\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  f.report(false);
  f.report(true);
  assert.equal(f.calls.length, 1);
  child.exit();
  await closing;
  assert.equal(completed, true);
  assert.equal(child.kills, 0);
});

test('enabling prewarms and disabling kills the idle process without opening a file', async t => {
  const f = await fixture(t, { enabled: false, folder });
  assert.equal(f.calls.length, 0);
  const path = 'program.cursorLogger.enabled';
  assert.deepEqual(await f.call('POST', '/api/config/set', { path, value: true }),
    { status: 200, body: { path, value: true } });
  const child = f.onlyChild();
  child.standby();
  assert.deepEqual((await f.status()).cursorLogger, { state: 'en espera' });
  assert.deepEqual(await f.call('POST', '/api/config/set', { path, value: false }),
    { status: 200, body: { path, value: false } });
  assert.equal(child.kills, 1);
  assert.equal(child.input, '');
  child.exit(null, 'SIGTERM');
  f.report(true, true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await f.status()).cursorLogger, { state: 'apagado' });
});

test('changing the folder kills the idle process before prewarming in the new folder', async t => {
  const f = await fixture(t, { enabled: true, folder });
  const child = f.onlyChild();
  child.standby();
  const nextFolder = 'D:\\Retakes';
  const result = await f.call('PUT', '/api/config', { program: { cursorLogger: { folder: nextFolder } } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.config.program.cursorLogger, { enabled: true, folder: nextFolder });
  assert.equal(child.kills, 1);
  assert.equal(child.input, '');
  f.onlyChild();
  child.exit(null, 'SIGTERM');
  assert.equal(f.calls.length, 2);
  const next = f.calls[1];
  assert.deepEqual(next.args.slice(-2), ['-Carpeta', nextFolder]);
  next.child.standby();
  assert.deepEqual((await f.status()).cursorLogger, { state: 'en espera' });
  assert.equal(next.child.input, '');
  f.report(true);
  assert.equal(next.child.input, 'start\n');
});

for (const reset of ['a new stream', 'a folder change']) {
  test('a standby exit retries once, then errors until ' + reset, async t => {
    const f = await fixture(t, { enabled: true, folder });
    const child = f.onlyChild();
    child.standby();
    child.exit(1);
    assert.equal(f.calls.length, 2);
    assert.equal(child.input, '');
    const retry = f.calls[1].child;
    retry.exit(1);
    f.report(false, true);
    f.report(false);
    assert.equal(f.calls.length, 2);
    assert.equal(retry.input, '');
    assert.deepEqual((await f.status()).cursorLogger, { state: 'error: el registrador terminó antes de tiempo' });
    if (reset === 'a new stream') f.report(true);
    else {
      const path = 'program.cursorLogger.folder', value = 'D:\\Retakes';
      assert.deepEqual(await f.call('POST', '/api/config/set', { path, value }),
        { status: 200, body: { path, value } });
    }
    assert.equal(f.calls.length, 3);
    const fresh = f.calls[2].child;
    fresh.standby();
    assert.equal(fresh.input, reset === 'a new stream' ? 'start\n' : '');
    assert.deepEqual((await f.status()).cursorLogger, { state: reset === 'a new stream' ? 'iniciando' : 'en espera' });
  });
}

test('application close sends EOF to an idle process and does not start it or prewarm again', async t => {
  const f = await fixture(t, { enabled: true, folder });
  const child = f.onlyChild();
  child.standby();
  const closing = f.app.closeHttp();
  assert.ok(child.stdin.writableEnded);
  assert.equal(child.input, '');
  assert.equal(child.kills, 0);
  f.report(true, true);
  child.exit();
  await closing;
  assert.equal(f.calls.length, 1);
  assert.equal(child.input, '');
});

for (const errorMode of ['throw', 'event', 'exit']) {
  test('logger ' + errorMode + ' failure only updates its own status', async t => {
    const error = new Error('spawn C:\\private\\PowerShell: access denied');
    const f = await fixture(t, { enabled: true, spawnError: errorMode === 'throw' ? error : undefined });
    const preSpawnFailure = errorMode === 'throw';
    assert.equal(f.calls.length, preSpawnFailure ? 2 : 1);
    f.report(true);
    const child = preSpawnFailure ? undefined : f.onlyChild();
    if (errorMode === 'event') {
      child.stderr.write('C:\\private\\cursor-logger.ps1');
      child.emit('error', error);
      child.exit(-1);
    }
    if (errorMode === 'exit') child.exit();
    f.report(true, true);
    const status = await f.status();
    assert.equal(status.meld.streaming, true);
    assert.equal(status.meld.recording, true);
    // A synchronous spawn failure is a standby failure; the next stream gets a fresh budget.
    assert.equal(f.calls.length, preSpawnFailure ? 4 : 1);
    assert.deepEqual(status.cursorLogger, {
      state: errorMode === 'exit' ? 'error: el registrador terminó antes de tiempo' : 'error: no se pudo iniciar el registrador',
    });
    assert.equal(child?.input ?? '', preSpawnFailure ? '' : 'start\n');
  });
}

test('invalid cursor folders are rejected by both config writes without changing settings or counters', async t => {
  const f = await fixture(t, { enabled: false, folder });
  const snapshot = async () => ({ config: await f.call('GET', '/api/config'), persistence: (await f.status()).persistence });
  const before = await snapshot();
  for (const invalid of [null, 42, 'relative', '/tmp/cursor', 'D:cursor', 'D:/cursor', '\\\\server\\cursor',
    'D:\\cursor\\..\\out', 'D:\\cursor\\\\out', 'D:\\cursor\\', 'D:\\cursor.\\out', 'D:\\cursor \\out',
    'D:\\AUX.txt', 'D:\\COM¹\\out', 'D:\\conout$', 'D:\\file:stream', 'D:\\with\nnewline', 'D:\\with\x7fdel']) {
    for (const [method, route, data] of [
      ['PUT', '/api/config', { program: { cursorLogger: { enabled: true, folder: invalid } } }],
      ['POST', '/api/config/set', { path: 'program.cursorLogger.folder', value: invalid }],
    ]) {
      assert.deepEqual(await f.call(method, route, data), { status: 400, body: { error:
        'program.cursorLogger.folder: se esperaba una ruta absoluta local de Windows o un valor vacío',
      } });
      assert.deepEqual(await snapshot(), before);
      assert.equal(f.calls.length, 0);
    }
  }
});

test('the existing Meld record-on-start setting remains writable and readable without starting a logger', async t => {
  const f = await fixture(t);
  const put = await f.call('PUT', '/api/config', { meld: { recordOnStart: true } });
  assert.equal(put.status, 200);
  assert.equal(put.body.config.program.recordOnStart, true);
  assert.deepEqual(await f.call('POST', '/api/config/set', { path: 'meld.recordOnStart', value: false }),
    { status: 200, body: { path: 'meld.recordOnStart', value: false } });
  assert.deepEqual(await f.call('GET', '/api/config?path=meld.recordOnStart'),
    { status: 200, body: { path: 'meld.recordOnStart', value: false } });
  assert.equal(f.calls.length, 0);
});
