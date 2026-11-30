import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildInto } from '../scripts/perf.mjs';
import { createApp } from '../src/server.mjs';
import { evaluateChrome } from './helpers/chrome-dom.mjs';
import { buttonByText, clickWhen, closeAll, closeChrome, findChrome, openChromePage, waitDom } from './helpers/react-browser.mjs';

const scratch = () => mkdtemp(path.join(tmpdir(), 'antena-cursor-panel-'));
const cleanup = dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
let panelBuild, buildDir;
after(() => buildDir && cleanup(buildDir));
async function buildPanel() {
  buildDir = await scratch();
  await buildInto(buildDir);
  return buildDir;
}

const title = `(document.querySelector('main h1')?.textContent ??
  document.querySelector('main [data-tour-view-ready="directo"]')?.dataset.tourViewReady)`;
const settings = `document.querySelector('#nav [aria-labelledby="nav-g-ajustes"]')`;
const input = (label, scope = 'main') => `([...document.querySelectorAll('${scope} label')]
  .find(l => l.textContent.trim() === ${JSON.stringify(label)})?.querySelector('input'))`;
const enabledLabel = 'Registrar el cursor durante el directo';
const folderLabel = 'Carpeta del registro (opcional)';
const enabledInput = input(enabledLabel);
const folderInput = input(folderLabel);
const resetButton = `(${buttonByText('Usar la carpeta predeterminada')})`;
const loggerStatus = `document.querySelector('main [role="status"]')?.textContent`;
const stored = expression => `fetch('/api/config').then(r => r.json()).then(({ program }) => ${expression})`;
const browser = { timeout: 90000 };

async function fixture(t, hash = '') {
  const bin = await findChrome();
  if (!bin) { t.skip('sin Chrome local; define CHROME_PATH'); return null; }
  const appDist = await (panelBuild ||= buildPanel());
  const dir = await scratch();
  let app, chrome;
  t.after(() => closeAll(() => chrome && closeChrome(chrome), async () => {
    if (!app) return;
    app.viewers.halt(); app.timers.stop();
    await app.drainAutoSession(); await app.drainChatMetrics(); await app.session.flush();
    await app.program.quiesceClose(); app.program.dispose();
  }, () => app?.closeHttp(), () => cleanup(dir)));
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
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch), signal: AbortSignal.timeout(5000) });
    const json = await response.json();
    assert.equal(response.status, 200, json.error);
    return json;
  };
  await api('/api/config', { panel: { onboardingDone: true } });
  const writes = [];
  app.server.on('request', (req, res) => {
    if (req.method === 'PUT' && req.url === '/api/config') res.once('finish', () => writes.push(res.statusCode));
  });
  chrome = await openChromePage(bin, 'about:blank');
  const { cdp } = chrome;
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urls: ['https://*'] });
  await cdp.send('Page.navigate', { url: `${base}/${hash}` });
  const ev = expression => evaluateChrome(cdp, expression, { timeoutMs: 5000 });
  const wait = expression => waitDom(cdp, expression);
  await wait(`!!${title} || !!document.querySelector('main [role="alert"]')`);
  return { api, ev, wait, writes, cdp, click: expression => clickWhen(cdp, expression),
    // Exercise live updates via normal SSE without launching PowerShell.
    publishCursorStatus: async cursorLogger => app.bus.send('status', { ...await api('/api/status'), cursorLogger }, ['panel']),
  };
}

async function typeFolder(f, value) {
  await f.ev(`${folderInput}.focus(); ${folderInput}.select()`);
  await f.cdp.send('Input.insertText', { text: value });
  assert.equal(await f.ev(`${folderInput}.value`), value);
}

async function pressEnter(f) {
  for (const type of ['keyDown', 'keyUp']) {
    await f.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
}

test('Ajustes enlaza con Registro de cursor entre Filtros y voz y General', browser, async t => {
  const f = await fixture(t); if (!f) return;
  const names = await f.ev(`[...${settings}.querySelectorAll('a')].map(a => a.textContent.trim())`);
  const filters = names.indexOf('Filtros y voz');
  assert.ok(filters >= 0);
  assert.deepEqual(names.slice(filters, filters + 3), ['Filtros y voz', 'Registro de cursor', 'General']);
  await f.click(`${settings}.querySelector('a[href="#/cursor"]')`);
  await f.wait(`${title} === 'Registro de cursor'`);
  assert.equal(await f.ev('location.hash'), '#/cursor');
  assert.equal(await f.ev(`${settings}.querySelector('a[aria-current="page"]').getAttribute('href')`), '#/cursor');
  assert.equal(await f.ev(`document.querySelector('main .crumb')?.textContent`), 'Ajustes');
});

test('el interruptor es optativo y el estado del registrador se actualiza desde el servidor', browser, async t => {
  const f = await fixture(t, '#/cursor'); if (!f) return;
  assert.equal(await f.ev(title), 'Registro de cursor');
  const config = async () => (await f.api('/api/config')).program.cursorLogger;
  assert.deepEqual(await config(), { enabled: false, folder: '' });
  assert.equal(await f.ev(`${enabledInput}.checked`), false);
  assert.deepEqual((await f.api('/api/status')).cursorLogger, { state: 'no disponible en este sistema' });
  assert.equal(await f.ev(loggerStatus), 'Registrador: no disponible en este sistema');
  assert.match(await f.ev(`document.querySelector('main').textContent`), /solo funciona en Windows/i);
  for (const enabled of [true, false]) {
    await f.click(enabledInput);
    await f.wait(stored(`program.cursorLogger.enabled === ${enabled}`));
    assert.equal(await f.ev(`${enabledInput}.checked`), enabled);
    assert.deepEqual(await config(), { enabled, folder: '' });
    assert.equal(await f.ev(loggerStatus), 'Registrador: no disponible en este sistema');
  }
  assert.deepEqual(f.writes, [200, 200]);

  const file = 'E:\\Videos\\directos\\_cursor\\cursor-2026-12-02_19-00-00.jsonl';
  for (const [state, lastFile] of [['en espera'], ['grabando', file], ['marca puesta', file],
    ['detenido', file], ['error: no se pudo iniciar el registrador', file]]) {
    await f.publishCursorStatus(lastFile ? { state, file: lastFile } : { state });
    const text = `Registrador: ${state}${lastFile ? ` · ${lastFile}` : ''}`;
    await f.wait(`${loggerStatus} === ${JSON.stringify(text)}`);
  }
});

test('la carpeta solo se guarda al salir o pulsar Intro, valida la ruta y permite restablecerla', browser, async t => {
  const f = await fixture(t, '#/cursor'); if (!f) return;
  assert.equal(await f.ev(title), 'Registro de cursor');
  const config = async () => (await f.api('/api/config')).program.cursorLogger;
  const custom = 'D:\\Grabaciones\\cursor';
  const montaje = 'E:\\Videos\\directos\\_cursor';
  const saved = value => f.wait(stored(`program.cursorLogger.folder === ${JSON.stringify(value)}`));
  assert.equal(await f.ev(`${folderInput}.placeholder`), '%USERPROFILE%\\Videos\\cursor');
  assert.ok((await f.ev(`document.querySelector('main').textContent`)).includes(montaje));
  assert.equal(await f.ev(`${resetButton}.disabled`), true);

  await typeFolder(f, 'D:\\Grabaciones');
  // Give both autosave timers time to fire, even for a valid but unfinished path.
  await delay(1200);
  assert.equal(await f.ev(`document.activeElement === ${folderInput}`), true);
  assert.deepEqual(f.writes, [], 'escribir no debe enviar una ruta a medio introducir');
  assert.deepEqual(await config(), { enabled: false, folder: '' });
  await typeFolder(f, custom);
  await f.ev(`${folderInput}.blur()`);
  await saved(custom);
  assert.deepEqual(await config(), { enabled: false, folder: custom });
  assert.equal(await f.ev(`${resetButton}.disabled`), false);

  await typeFolder(f, montaje);
  assert.deepEqual(f.writes, [200]);
  await pressEnter(f);
  await saved(montaje);
  assert.deepEqual(await config(), { enabled: false, folder: montaje });
  assert.deepEqual(f.writes, [200, 200]);

  const snapshot = async () => ({ config: await f.api('/api/config'), persistence: (await f.api('/api/status')).persistence });
  const before = await snapshot();
  await typeFolder(f, '-Command x');
  await f.ev(`${folderInput}.blur()`);
  const error = 'program.cursorLogger.folder: se esperaba una ruta absoluta local de Windows o un valor vacío';
  await f.wait(`document.querySelector('.toast.err[role="status"]')?.textContent === ${JSON.stringify(error)}`);
  assert.deepEqual(f.writes, [200, 200, 400]);
  assert.deepEqual(await snapshot(), before);

  await f.click(resetButton);
  await saved('');
  await f.wait(`${folderInput}.value === '' && ${resetButton}.disabled`);
  assert.deepEqual(await config(), { enabled: false, folder: '' });
  assert.deepEqual(f.writes, [200, 200, 400, 200]);
});

test('las opciones del directo en Meld ya no contienen los controles ni el estado del registro', browser, async t => {
  const f = await fixture(t, '#/meld/conexion'); if (!f) return;
  assert.equal(await f.ev(title), 'Programa de emisión');
  assert.equal(await f.ev(`document.querySelector('#h-live-options').textContent`), 'Opciones del directo');
  assert.equal(await f.ev(`!!${enabledInput}`), false);
  assert.equal(await f.ev(`!!${folderInput}`), false);
  assert.doesNotMatch(await f.ev(`document.querySelector('main').textContent`), /Registrador:/);
});

test('Meld conserva la edición y el guardado manual de las otras opciones del directo', browser, async t => {
  const f = await fixture(t, '#/meld/conexion'); if (!f) return;
  const autoSession = input('Empezar un directo nuevo en el panel al empezar a emitir');
  const recordOnStart = input('Grabar al empezar el directo');
  const before = (await f.api('/api/config')).program;
  assert.equal(await f.ev(`${autoSession}.checked`), before.autoSession);
  assert.equal(await f.ev(`${recordOnStart}.checked`), before.recordOnStart);
  await f.click(autoSession);
  await f.click(recordOnStart);
  assert.deepEqual((await f.api('/api/config')).program, before);
  assert.deepEqual(f.writes, []);
  await f.click(`document.querySelector('.lv-savebar button.eg-btn--secondary')`);
  await f.wait(`document.querySelector('.lv-savebar [role="status"]')?.textContent === 'Todo guardado'`);
  assert.deepEqual((await f.api('/api/config')).program, { ...before, autoSession: !before.autoSession, recordOnStart: !before.recordOnStart });
  assert.deepEqual(f.writes, [200]);
});
