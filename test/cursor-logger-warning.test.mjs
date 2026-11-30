import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cursorLoggerNotice } from '../app/src/lib/cursor-logger-status.ts';

const started = 10_000;
const grace = 5_000;
const notice = overrides => cursorLoggerNotice({
  enabled: true, streaming: true, recording: false, state: 'grabando',
  now: started + grace + 1, streamingSince: started, ...overrides,
});
const recording = { tone: 'ok', text: 'Cursor: grabando' };

for (const [name, overrides] of [['disabled', { enabled: false }], ['off air', { streaming: false }]]) {
  test(`cursor notices are suppressed when ${name}`, () => {
    // Compare with the same live status with the setting on.
    assert.deepEqual(notice(), recording);
    assert.equal(notice(overrides), null);
    assert.equal(notice({ ...overrides, state: 'error: no se pudo iniciar el registrador' }), null);
  });
}

test('cursor recording is shown immediately and stays quiet if the program is not recording', () => {
  assert.deepEqual(notice({ now: started }), recording);
  assert.deepEqual(notice(), recording);
});

test('the sync mark is shown without a warning, even after the grace period', () => {
  const marked = { tone: 'ok', text: 'Cursor: grabando · marca puesta' };
  assert.deepEqual(notice({ state: 'marca puesta', recording: true, now: started }), marked);
  assert.deepEqual(notice({ state: 'marca puesta', recording: true }), marked);
});

test('non-recording states warn from five seconds into the live stream', () => {
  for (const state of ['en espera', 'iniciando', 'deteniendo', 'detenido', 'apagado',
    'error: no se pudo iniciar el registrador', 'no disponible en este sistema']) {
    assert.equal(notice({ state, now: started }), null);
    assert.equal(notice({ state, now: started + grace - 1 }), null);
    const warning = { tone: 'warn', text: `Cursor: no está grabando (${state})` };
    assert.deepEqual(notice({ state, now: started + grace }), warning);
    assert.deepEqual(notice({ state }), warning);
  }
});

test('a missing sync mark warns only after the program and the cursor have both been recording for five seconds', () => {
  const lateRecording = started + 30_000;
  const pending = { recording: true, markPendingSince: lateRecording };
  const warning = { tone: 'warn', text: 'Cursor: sin marca de sincronización' };
  assert.deepEqual(notice({ ...pending, now: lateRecording + grace + 1 }), warning);
  assert.deepEqual(notice({ ...pending, now: lateRecording + grace }), recording);
  assert.deepEqual(notice({ ...pending, now: lateRecording + grace - 1 }), recording);
  assert.deepEqual(notice({ ...pending, now: lateRecording }), recording);
  assert.deepEqual(notice({ recording: true }), warning);
});
