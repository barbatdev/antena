import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildInto } from '../scripts/perf.mjs';
import { createApp } from '../src/server.mjs';
import { evaluateChrome } from './helpers/chrome-dom.mjs';
import { closeAll, closeChrome, findChrome, openChromePage, waitDom } from './helpers/react-browser.mjs';

const stage = "document.querySelector('main .lv-slide .eg-stage iframe')";
const src = overlay => `/custom/${encodeURIComponent(overlay.id)}`;
const link = overlay => `document.querySelector('main a[href="#/overlays/${encodeURIComponent(overlay.id)}"]')`;
const thumb = overlay => `${link(overlay)}?.closest('.lv-card')?.querySelector('.lv-cthumb')`;
const thumbnailFrame = overlay => `${thumb(overlay)}?.querySelector('iframe')`;
const customFrame = frame => `${frame}?.contentDocument?.querySelector('#frame')`;
const probe = frame => `window.previewProbes?.get(${customFrame(frame)}?.contentWindow)`;

test('Personalizados loads only visible card previews and still renders the editor preview', { timeout: 90000 }, async t => {
  const bin = await findChrome();
  if (!bin) return t.skip('sin Chrome local; define CHROME_PATH');
  const scratch = await mkdtemp(path.join(tmpdir(), 'antena-custom-preview-'));
  const appDist = path.join(scratch, 'dist');
  let app, chrome;
  t.after(() => closeAll(
    () => chrome && closeChrome(chrome),
    () => { app?.viewers.stop(); app?.timers.stop(); },
    () => app?.closeHttp(),
    () => rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  ));
  await buildInto(appDist);
  app = await createApp({ appDist, dataDir: path.join(scratch, 'data'), mediaDir: path.join(scratch, 'media'), push: {}, log: () => {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (target, method, body) => {
    const response = await fetch(base + target, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, `${method} ${target}`);
    return response.json();
  };
  await api('/api/config', 'PUT', { panel: { onboardingDone: true } });
  const createOverlay = async (name, width, height, title) => {
    const { overlay } = await api('/api/custom-overlays', 'POST', {
      name, width, height, transparent: false,
      fields: [{ key: 'title', type: 'text', default: title }],
      html: '<div id="overlay-title" hidden></div>',
      css: '#overlay-title { margin: 24px; padding: 18px; font-size: 64px; color: white; background: #315eb0; }',
      js: `antena.ready.then(() => {
        const marker = document.getElementById('overlay-title');
        marker.textContent = antena.settings.title;
        marker.hidden = false;
        const { width, height } = marker.getBoundingClientRect();
        // Report from the actual opaque frame without relaxing its sandbox for the test.
        window.top.postMessage({ previewProbe: {
          text: marker.textContent, width, height,
          visible: marker.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        } }, '*');
      });`,
    });
    return { ...overlay, title };
  };
  const first = await createOverlay('Marco de cámara', 1920, 1080, 'Rótulo de prueba');
  const second = await createOverlay('Cartel vertical', 450, 900, 'Cartel vertical de prueba');
  const requests = new Set();
  app.server.on('request', req => { if (req.url.startsWith('/custom/')) requests.add(req.url); });

  chrome = await openChromePage(bin, 'about:blank');
  const c = chrome.cdp;
  const ev = expression => evaluateChrome(c, expression, { timeoutMs: 5000 });
  const wait = expression => waitDom(c, expression, { timeoutMs: 12000 });
  const viewport = (width, height) => c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const scrollTo = overlay => ev(`${thumb(overlay)}.scrollIntoView({ block: 'start', behavior: 'instant' }); true`);
  const htmlFallback = overlay => ev(`${thumb(overlay)}?.querySelector('.lv-coverlay')?.textContent.trim()`);
  const assertPreview = async (frame, overlay) => {
    await wait(`!!${probe(frame)}`);
    const preview = await ev(`(() => {
      const frame = ${frame};
      const { width, height } = frame.getBoundingClientRect();
      return { src: frame.getAttribute('src'), width, height, canvas: [frame.clientWidth, frame.clientHeight],
        outerSandbox: frame.getAttribute('sandbox'), sandbox: ${customFrame(frame)}.getAttribute('sandbox'),
        rendered: ${probe(frame)} };
    })()`);
    assert.equal(preview.src, src(overlay));
    assert.deepEqual(preview.canvas, [overlay.width, overlay.height]);
    assert.equal(preview.outerSandbox, null, 'the trusted shell stays same-origin');
    assert.equal(preview.sandbox, 'allow-scripts', 'the overlay itself remains sandboxed');
    assert.ok(preview.width > 0 && preview.height > 0, `preview must have non-zero size: ${JSON.stringify(preview)}`);
    assert.equal(preview.rendered.text, overlay.title);
    assert.ok(preview.rendered.visible && preview.rendered.width > 0 && preview.rendered.height > 0, 'the overlay HTML is visible inside the sandbox');
    return preview;
  };
  const assertThumbnail = async overlay => {
    const { width, height } = await assertPreview(thumbnailFrame(overlay), overlay);
    const thumbSize = await ev(`[${thumb(overlay)}.clientWidth, ${thumb(overlay)}.clientHeight]`);
    assert.ok(width <= thumbSize[0] + 1 && height <= thumbSize[1] + 1, 'the whole scaled canvas fits in the thumbnail');
    assert.deepEqual(await ev(`(() => {
      const frame = ${thumbnailFrame(overlay)};
      return [getComputedStyle(frame).pointerEvents, frame.tabIndex, ${thumb(overlay)}.getAttribute('aria-hidden')];
    })()`), ['none', -1, 'true']);
    assert.equal(await ev(`${thumb(overlay)}.querySelector('.lv-coverlay') === null`), true);
  };

  await c.send('Network.enable');
  await c.send('Network.setBlockedURLs', { urls: ['https://*'] });
  await viewport(570, 230);
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (self === top) {
      window.previewProbes = new WeakMap();
      addEventListener('message', e => {
        if (e.origin === 'null' && e.source && e.data?.previewProbe) window.previewProbes.set(e.source, e.data.previewProbe);
      });
      // The public API normally supplies both dimensions; simulate an incomplete snapshot.
      const missing = new URLSearchParams(location.search).get('missing');
      if (missing) {
        const fetchState = window.fetch.bind(window);
        window.fetch = async (url, options) => {
          const response = await fetchState(url, options);
          if (new URL(url, location.href).pathname !== '/api/state') return response;
          const state = await response.json();
          delete state.customOverlays.find(o => o.id === ${JSON.stringify(first.id)})[missing];
          return Response.json(state);
        };
      }
    }
  ` });
  await c.send('Page.navigate', { url: `${base}/#/overlays` });
  await wait(`!!${thumb(first)} && !!${thumb(second)}`);
  assert.equal(await ev("document.querySelector('main h1').textContent.trim()"), 'Personalizados');
  await scrollTo(first);
  assert.equal(await ev(`${thumb(second)}.getBoundingClientRect().top >= innerHeight`), true, 'second card starts below the viewport');
  await assertThumbnail(first);
  assert.equal(await ev(`${thumbnailFrame(second)} === null`), true);
  assert.equal(requests.has(src(second)), false, 'the second preview must not be requested before it becomes visible');
  assert.equal(await htmlFallback(second), 'HTML');

  await scrollTo(second);
  await assertThumbnail(second);
  await wait(`${thumbnailFrame(first)} === null`);
  assert.equal(await htmlFallback(first), 'HTML');
  assert.equal(await ev("document.querySelectorAll('main .lv-cthumb iframe').length"), 1);

  await ev(`${link(second)}.click()`);
  await assertPreview(stage, second);
  assert.equal(await ev("document.querySelectorAll('main .lv-cthumb iframe').length"), 0, 'the slide covers the list');

  await viewport(1440, 900);
  for (const missing of ['width', 'height']) {
    requests.clear();
    await c.send('Page.navigate', { url: `${base}/?missing=${missing}#/overlays` });
    await assertThumbnail(second);
    assert.equal(await ev(`${thumb(first)}.getBoundingClientRect().bottom < innerHeight`), true, 'the first thumbnail is in view');
    assert.equal(await ev(`${thumbnailFrame(first)} === null`), true);
    assert.equal(requests.has(src(first)), false, `missing ${missing} must not start a preview request`);
    assert.equal(await htmlFallback(first), 'HTML');
  }
});
