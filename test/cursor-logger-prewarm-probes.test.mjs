// Regression pins from the independent verification of the prewarmed cursor logger (S7, S3, S5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createCursorLogger } from '../src/cursor-logger.mjs';

const tick = () => new Promise(r => setTimeout(r, 5));
class FakeChild extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); input = ''; kills = 0; exited = false; ended = false; pid = 1;
  stdin = new Writable({ write: (c, _, d) => { this.input += c.toString(); d(); }, final: d => { this.ended = true; d(); } });
  standby() { this.stdout.write('{"standby":true}\r\n'); }
  ready(f = 'D:\\c\\cursor-1.jsonl') { this.stdout.write(JSON.stringify({ ready: true, file: f }) + '\r\n'); }
  kill() { this.kills++; setImmediate(() => this.exit(null)); return true; }
  exit(code = 0) { if (this.exited) return; this.exited = true; this.emit('exit', code); this.stdout.end(); this.stderr.end(); setImmediate(() => this.emit('close', code)); }
}
function mk() {
  const kids = []; let maxAlive = 0;
  const l = createCursorLogger({ platform: 'win32', systemRoot: 'C:\\Windows', tempDir: 'C:\\T', userProfile: 'C:\\Users\\U',
    spawn: (exe, args, opts) => {
      const c = Object.assign(new FakeChild(), { exe, args, opts }); kids.push(c);
      maxAlive = Math.max(maxAlive, kids.filter(k => !k.exited).length); return c;
    } });
  return { l, kids, get maxAlive() { return maxAlive; } };
}
const off = { streaming: false, recording: false };
const on = { streaming: true, streamingKnown: true, recording: false };
const rec = { streaming: true, streamingKnown: true, recording: true, recordingKnown: true };
const S = (enabled, folder = '') => ({ enabled, folder });

test('S7/S5: prewarm spawns once with fixed args and writes nothing until start', async () => {
  const f = mk(); f.l.observe(off, S(true)); await tick();
  const k = f.kids[0];
  assert.deepEqual(k.args.filter(a => !a.endsWith('.ps1')), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'None', '-File', '-Control']);
  assert.equal(k.opts.shell, false); assert.equal(k.opts.windowsHide, true); assert.equal(k.input, '');
  k.standby(); await tick(); assert.equal(f.l.status().state, 'en espera');
  for (let i = 0; i < 5; i++) f.l.observe(off, S(true));
  await tick(); assert.equal(f.kids.length, 1);
});

test('S7: repeated folder changes in standby never overlap two children', async () => {
  const f = mk(); f.l.observe(off, S(true)); await tick(); f.kids[0].standby(); await tick();
  f.l.observe(off, S(true, 'E:\\a')); f.l.observe(off, S(true, 'E:\\b'));
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(f.maxAlive, 1); assert.deepEqual(f.kids.at(-1).args.slice(-2), ['-Carpeta', 'E:\\b']);
});

test('S7: a stream that starts while the standby compiles keeps start, marca, fin order', async () => {
  const f = mk(); f.l.observe(off, S(true)); await tick(); const k = f.kids[0];
  f.l.observe(on, S(true)); f.l.observe(rec, S(true)); await tick(); assert.equal(k.input, 'start\n');
  k.stdout.write('{"standby":true}\n{"ready":true,"file":"D:\\\\c\\\\x.jsonl"}\n'); await tick();
  f.l.observe(off, S(true)); await tick(); assert.equal(k.input, 'start\nmarca\nfin\n');
});

test('S7: unexpected standby exits retry once only; the next stream gets one attempt, none mid-stream', async () => {
  const f = mk(); f.l.observe(off, S(true)); await tick();
  f.kids[0].exit(1); await tick(); await tick(); f.kids[1].exit(1); await tick(); await tick();
  for (let i = 0; i < 10; i++) f.l.observe(off, S(true));
  await tick(); assert.equal(f.kids.length, 2);
  f.l.observe(on, S(true)); await tick(); assert.equal(f.kids.length, 3);
  f.kids[2].exit(1); await tick(); await tick(); assert.equal(f.kids.length, 3);
});

test('S7: turning it off and on during a kill keeps a single child', async () => {
  const f = mk(); f.l.observe(off, S(true)); await tick(); f.kids[0].standby(); await tick();
  f.l.observe(off, S(false)); f.l.observe(off, S(true));
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(f.maxAlive, 1); assert.equal(f.kids.length, 2);
});

test('S3: disabling while capturing sends fin instead of killing; a folder change mid-stream waits', async () => {
  const f = mk(); f.l.observe(on, S(true)); await tick(); const k = f.kids[0]; k.standby(); k.ready(); await tick();
  f.l.observe(on, S(true, 'E:\\n')); await tick(); assert.equal(k.kills, 0); assert.equal(f.kids.length, 1);
  f.l.observe(on, S(false, 'E:\\n')); await tick(); assert.equal(k.kills, 0); assert.equal(k.input, 'start\nfin\n');
});
