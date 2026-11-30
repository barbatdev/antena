import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

async function start(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'antena-interview-css-'));
  let app;
  t.after(async () => {
    try {
      if (app) {
        app.teleprompter.stop(); app.viewers.stop(); app.timers.stop();
        await app.program.quiesceClose(); app.program.dispose(); await app.closeHttp();
      }
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  app = await createApp({ dataDir, mediaDir: path.join(dataDir, 'media'), push: {}, log: () => {} });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (method, url, body, headers) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: r.status, body: await r.json() };
  };
  const ok = async (method, url, body, headers) => {
    const r = await request(method, url, body, headers);
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body.error ?? '')}`);
    return r.body;
  };
  const css = async () => (await ok('GET', '/api/widgets')).widgets.interview;
  return { request, ok, css };
}

test('interview CSS is independent per theme and survives a config export and import', async t => {
  const f = await start(t);
  const normalCss = '.q { color: red; }', navidadCss = '.q { color: green; }';
  const save = async css => assert.deepEqual((await f.ok('PUT', '/api/widgets', { interview: { css } })).widgets.interview, { css });
  const activate = async id => assert.equal((await f.ok('POST', `/api/themes/${id}/activate`)).theme.id, id);

  await save(normalCss);
  const { theme } = await f.ok('POST', '/api/themes/from-default', { name: 'Navidad' });
  await activate(theme.id);
  assert.deepEqual(await f.css(), { css: '' }, 'a theme from defaults starts with empty interview CSS');
  await save(navidadCss);
  await activate('normal');
  assert.deepEqual(await f.css(), { css: normalCss });
  await activate(theme.id);
  assert.deepEqual(await f.css(), { css: navidadCss });

  const file = await f.ok('GET', '/api/config/export?format=json');
  assert.deepEqual(file.config.widgets.interview, { css: navidadCss });
  assert.deepEqual(file.config.themes.saved.find(x => x.id === 'normal').look.widgets.interview, { css: normalCss });
  const restored = await start(t);
  const { fingerprint } = await restored.ok('POST', '/api/config/import/preview', file);
  await restored.ok('POST', '/api/config/import', file, { 'x-config-fingerprint': fingerprint });
  assert.deepEqual(await restored.css(), { css: navidadCss });
  assert.equal((await restored.ok('POST', '/api/themes/normal/activate')).theme.id, 'normal');
  assert.deepEqual(await restored.css(), { css: normalCss });
});

test('non-text interview CSS is rejected like other widget CSS without changing config or counters', async t => {
  const f = await start(t);
  await f.ok('PUT', '/api/widgets', { interview: { css: '.q { color: red; }' } });
  const snapshot = async () => ({
    state: await f.ok('GET', '/api/widgets'),
    config: (await f.ok('GET', '/api/config/export?format=json')).config,
    persistence: (await f.ok('GET', '/api/status')).persistence,
  });
  const before = await snapshot();
  for (const css of [5, false, [], {}]) {
    const result = await f.request('PUT', '/api/widgets', { interview: { css }, rotator: { label: 'No debe guardarse' } });
    assert.deepEqual(result, { status: 400, body: { error: 'widgets.interview.css: se esperaba un texto' } }, JSON.stringify(css));
    assert.deepEqual(await snapshot(), before, 'the whole patch was rejected before mutation');
  }
});

test('rotator CSS can still be saved and cleared and rejects a non-text patch unchanged', async t => {
  const f = await start(t);
  const before = (await f.ok('GET', '/api/widgets')).widgets.rotator;
  assert.equal(before.css, '');
  const css = '.item { color: red; }';
  const saved = { ...before, css };
  assert.deepEqual((await f.ok('PUT', '/api/widgets', { rotator: { css } })).widgets.rotator, saved);
  assert.deepEqual(await f.request('PUT', '/api/widgets', { rotator: { css: 5 } }),
    { status: 400, body: { error: 'widgets.rotator.css: se esperaba un texto' } });
  assert.deepEqual((await f.ok('GET', '/api/widgets')).widgets.rotator, saved);
  assert.deepEqual((await f.ok('PUT', '/api/widgets', { rotator: { css: '' } })).widgets.rotator, before);
  assert.deepEqual((await f.ok('GET', '/api/widgets')).widgets.rotator, before);
});
