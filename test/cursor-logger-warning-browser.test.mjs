import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildInto } from '../scripts/perf.mjs';
import { createApp } from '../src/server.mjs';
import { evaluateChrome } from './helpers/chrome-dom.mjs';
import { closeAll, closeChrome, findChrome, openChromePage, waitDom } from './helpers/react-browser.mjs';

const failed = 'error: no se pudo iniciar el registrador';
const warning = `Cursor: no está grabando (${failed})`;
const marked = 'Cursor: grabando · marca puesta';
const recordingWarning = 'No se pudo iniciar la grabación en el programa de emisión. Comprueba la grabación.';

async function fixture(t) {
  const bin = await findChrome();
  if (!bin) { t.skip('sin Chrome local; define CHROME_PATH'); return null; }
  const dir = await mkdtemp(path.join(tmpdir(), 'antena-cursor-warning-'));
  const appDist = path.join(dir, 'dist'), pages = [];
  let app;
  t.after(() => closeAll(...pages.map(page => () => closeChrome(page)), async () => {
    if (!app) return;
    app.viewers.halt(); app.timers.stop();
    await app.drainAutoSession(); await app.drainChatMetrics(); await app.session.flush();
    await app.program.quiesceClose(); app.program.dispose();
  }, () => app?.closeHttp(), () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
  await buildInto(appDist);
  app = await createApp({ appDist, dataDir: path.join(dir, 'data'), mediaDir: path.join(dir, 'media'),
    push: {}, log: () => {}, cursorLoggerOptions: { platform: 'linux' } });
  app.viewers.stop();
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (route, patch) => {
    const response = await fetch(base + route, { method: patch ? 'PUT' : 'GET',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch), signal: AbortSignal.timeout(5000) });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  };
  await api('/api/config', { panel: { onboardingDone: true },
    program: { autoSession: false, cursorLogger: { enabled: true } } });
  app.meld.setStatus({ state: 'conectado', streaming: false, streamingKnown: true, recording: false, recordingKnown: true });
  const open = async (route, width, header) => {
    const page = await openChromePage(bin, 'about:blank');
    pages.push(page);
    const { cdp } = page;
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['https://*'] });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: base + route });
    const wait = expression => waitDom(cdp, expression, { timeoutMs: 12000 });
    const ev = expression => evaluateChrome(cdp, expression, { timeoutMs: 5000 });
    await wait(`!!document.querySelector('${header}')`);
    const text = `document.querySelector('${header}').textContent`;
    const status = message => `[...document.querySelectorAll('${header} [role="status"]')]
      .find(el => el.textContent === ${JSON.stringify(message)} && el.getClientRects().length)`;
    return { wait, ev, text, status };
  };
  const dock = await open('/dock', 420, '.d-top');
  const panel = await open('/#/directo', 1280, '[data-tour-view-ready="directo"]');
  const deadline = Date.now() + 10_000;
  while ([...app.bus.clients].filter(client => client.kind === 'panel').length < 2) {
    assert.ok(Date.now() < deadline, 'both pages must subscribe to live state');
    await delay(25);
  }
  const start = () => app.meld.setStatus({ streaming: true, recording: true, recordingWarning });
  // Like the settings browser fixture, deliver a synthetic logger state on the normal SSE channel.
  const publish = async state => app.bus.send('status', { ...await api('/api/status'), cursorLogger: { state } }, ['panel']);
  const disable = () => api('/api/config', { program: { cursorLogger: { enabled: false } } });
  return { dock, panel, start, publish, disable };
}

test('the dock and Directo reflect the live cursor logger state', { timeout: 90000 }, async t => {
  const f = await fixture(t); if (!f) return;
  const views = [f.dock, f.panel];
  const waitText = text => Promise.all(views.map(v => v.wait(`${v.text}.includes(${JSON.stringify(text)})`)));
  const waitWarning = () => Promise.all(views.map(v => v.wait(`!!(${v.status(warning)})`)));

  f.start();
  await f.publish(failed);
  await waitText('En directo');
  // The existing Meld warning remains alongside any new cursor notice.
  await f.dock.wait(`!!(${f.dock.status(recordingWarning)})`);
  await t.test('a failed logger warns on both surfaces, and Directo links to its settings', async () => {
    await waitWarning();
    assert.equal(await f.panel.ev(`(${f.panel.status(warning)}).querySelector('a')?.getAttribute('href')`), '#/cursor');
  });

  await t.test('a completed mark replaces the warning with a recording hint', async () => {
    await f.publish('marca puesta');
    await waitText(marked);
    for (const v of views) {
      assert.equal(await v.ev(`!!(${v.status(warning)})`), false);
      assert.equal(await v.ev(`${v.text}.includes('Cursor: sin marca de sincronización')`), false);
    }
  });

  await t.test('turning the setting off removes the warning while still live', async () => {
    await f.publish(failed);
    await waitWarning();
    const saved = await f.disable();
    assert.equal(saved.config.program.cursorLogger.enabled, false);
    await Promise.all(views.map(v => v.wait(`!${v.text}.includes('Cursor:') && ${v.text}.includes('En directo')`)));
    assert.equal(await f.dock.ev(`!!(${f.dock.status(recordingWarning)})`), true);
  });
});
