// Regression pins from the independent verification of the cursor logger (S2, S3, S5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createCursorLogger, validCursorLoggerFolder } from '../src/cursor-logger.mjs';
import { validatePath } from '../src/config-schema.mjs';

const bad = ['-Command x', 'C:\\a" -Command calc', '\\\\?\\C:\\x', '\\\\server\\share', '\\\\.\\COM1', 'C:\\a\x00b', 'C:\\a\nb',
  'C:\\con', 'C:\\x\\NUL.txt', 'C:\\conin$', 'C:\\com¹', 'C:\\a\\', 'C:/a', 'C:a', 'C:\\a\\..\\b', 'C:\\a.', 'C:\\a ', 'C:\\a:b', null, 5];
test('S5: folder validator rejects injection, UNC, device and reserved paths', () => {
  for (const v of bad) {
    assert.equal(validCursorLoggerFolder(v), false, JSON.stringify(v));
    assert.ok(validatePath('program.cursorLogger.folder', v).length, JSON.stringify(v));
  }
  for (const v of ['', 'C:\\', 'E:\\Videos\\directos\\_cursor', 'D:\\Zoom de Dani']) assert.equal(validCursorLoggerFolder(v), true, v);
});

class Child extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); input = ''; pid = 1; dead = false; killed = false;
  stdin = new Writable({ write: (c, _, cb) => this.dead ? cb(Object.assign(new Error('EPIPE'), { code: 'EPIPE' })) : (this.input += c, cb()) });
  standby() { this.stdout.write('{"standby":true}\n'); }
  ready() { this.stdout.write(JSON.stringify({ ready: true, file: 'C:\\U\\cursor-1.jsonl' }) + '\n'); }
  kill() { this.killed = true; return true; }
  exit(code = 0) { this.emit('exit', code); this.stdout.end(); this.stderr.end(); this.emit('close', code); }
}
const mk = (o = {}) => {
  const calls = [];
  const lg = createCursorLogger({ platform: 'win32', systemRoot: 'C:\\Windows', tempDir: 'C:\\Temp', userProfile: 'C:\\Users\\U',
    spawn: (exe, args, opt) => { const c = new Child(); calls.push({ exe, args, opt, c }); return c; }, ...o });
  return { lg, calls };
};
const tick = () => new Promise(r => setImmediate(r));
const on = { enabled: true, folder: '' };
const st = (streaming, recording = false) => ({ streaming, streamingKnown: true, recording, recordingKnown: true });

test('S5: off by default, fixed exe and args, minimal env, an invalid hand-edited folder never spawns', async () => {
  const a = mk(); a.lg.observe(st(true, true), undefined); await tick(); assert.equal(a.calls.length, 0);
  a.lg.observe(st(false), { enabled: true, folder: 'D:\\A B' }); await tick();
  assert.equal(a.calls.length, 1);
  const { exe, args, opt, c } = a.calls[0];
  assert.equal(c.input, '');
  assert.equal(exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(args.slice(-3), ['-Control', '-Carpeta', 'D:\\A B']);
  assert.equal(opt.shell, false);
  assert.deepEqual(Object.keys(opt.env).sort(), ['PATH', 'PSModulePath', 'SystemRoot', 'TEMP', 'TMP', 'WINDIR']);
  const b = mk(); b.lg.observe(st(false), { enabled: true, folder: '-Command calc' }); await tick();
  assert.equal(b.calls.length, 0); assert.match(b.lg.status().state, /^error/);
});

test('S2: single instance, marca once across recording toggles, fin, restart only after exit', async () => {
  const a = mk(); for (let i = 0; i < 5; i++) a.lg.observe(st(true), on); await tick();
  assert.equal(a.calls.length, 1); const c = a.calls[0].c; c.standby(); c.ready(); await tick();
  a.lg.observe(st(true, true), on); a.lg.observe(st(true, false), on); a.lg.observe(st(true, true), on); await tick();
  a.lg.observe(st(false), on); await tick(); assert.equal(c.input, 'start\nmarca\nfin\n');
  a.lg.observe(st(true), on); await tick(); assert.equal(a.calls.length, 1);
  c.exit(0); await tick(); assert.equal(a.calls.length, 2);
  assert.equal(a.calls[1].c.input, 'start\n');
});

test('S2: a stream that ends before the ready line queues start and fin but no marca', async () => {
  const a = mk(); a.lg.observe(st(true, true), on); await tick(); const c = a.calls[0].c;
  a.lg.observe(st(false), on); c.standby(); c.ready(); await tick(); assert.equal(c.input, 'start\nfin\n');
  c.exit(0); await tick(); assert.deepEqual(a.lg.status(), { state: 'detenido', file: 'C:\\U\\cursor-1.jsonl' });
  assert.equal(a.calls.length, 2); assert.equal(a.calls[1].c.input, '');
});

test('S2/S3: EPIPE on a dead child only updates the status', async () => {
  const errs = []; const h = e => errs.push(e); process.on('unhandledRejection', h); process.on('uncaughtException', h);
  try {
    const a = mk(); a.lg.observe(st(true), on); await tick(); const c = a.calls[0].c; c.standby(); c.ready(); await tick();
    c.dead = true; a.lg.observe(st(true, true), on); await tick(); await tick();
    const p = a.lg.close(); c.exit(1); await p; await tick();
    assert.equal(errs.length, 0);
    assert.deepEqual(a.lg.status(), { state: 'error: no se pudo comunicar con el registrador', file: 'C:\\U\\cursor-1.jsonl' });
  } finally { process.off('unhandledRejection', h); process.off('uncaughtException', h); }
});

test('S2: a child that ignores fin is killed at 4500 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = mk(); a.lg.observe(st(true), on); await tick(); const c = a.calls[0].c; c.standby(); c.ready(); await tick();
  let done = false; a.lg.close().then(() => { done = true; });
  t.mock.timers.tick(4499); await tick(); assert.equal(c.killed, false); assert.equal(done, false);
  t.mock.timers.tick(2); await tick(); assert.equal(c.killed, true); assert.equal(done, true);
});

test('S3: a crash mid-stream does not respawn; a Meld disconnect keeps the logger running', async () => {
  const a = mk(); a.lg.observe(st(true), on); await tick(); const c = a.calls[0].c; c.standby(); c.ready(); await tick();
  a.lg.observe({ streaming: true, streamingKnown: false, recording: false, recordingKnown: false }, on); await tick();
  assert.equal(c.input, 'start\n');
  c.exit(1); await tick(); a.lg.observe(st(true, true), on); await tick();
  assert.equal(a.calls.length, 1); assert.match(a.lg.status().state, /^error/);
  a.lg.observe(st(false), on); await tick();
  assert.equal(a.calls.length, 2); assert.equal(a.calls[1].c.input, '');
});
