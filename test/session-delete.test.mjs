// Delete past streams: DELETE /api/sessions/:id removes one archived stream (its archive and its
// .meta.json cache). The current stream, one still being archived and one whose metrics are still
// owed to a push export are refused with 409 and nothing is touched. Media and the «Últimos»
// history are never part of a delete. Synthetic loopback data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { Session } from '../src/session.mjs';
// Namespace import: a missing helper fails its own test instead of the whole file.
import * as model from '../app/src/panel/views/directos/model.ts';

const TOKEN = 'SYNTHETIC-DELETE-TOKEN';
const LIVE = 'live-1';
const OLDER = { id: '2026-01-02T03-04-05-006Z', startedAt: '2026-01-02T03:04:05.006Z', endedAt: '2026-01-02T03:14:05.006Z' };
const NEWER = { id: '2026-02-10T03-04-05-006Z', startedAt: '2026-02-10T03:04:05.006Z', endedAt: '2026-02-10T04:04:05.006Z' };
const MSG = {
  invalid: 'Id de directo no válido.',
  unknown: 'No existe ese directo',
  current: 'El directo actual no se puede borrar.',
  pending: 'Ese directo aún se está archivando; vuelve a intentarlo en unos segundos.',
  push: 'Este directo tiene métricas pendientes de enviar o de comprobar; vuelve a intentarlo más tarde.',
};
const archive = (stream, title, extra = {}) => ({ ...stream, title, events: [], notes: [], goalOffsets: {}, meldAutoSession: true, ...extra });
const meta = data => ({ id: data.id, title: data.title, startedAt: data.startedAt, endedAt: data.endedAt, events: data.events.length });
const follow = (id, user, at) => ({ id, type: 'follow', at, user, text: user, vars: { user } });
const defaults = () => [archive(OLDER, 'Older stream'),
  archive(NEWER, 'Newer stream', { events: [follow('e1', 'ana', '2026-02-10T03:30:00.000Z')] })];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timeout: ${label}`);
    await sleep(5);
  }
}
// Every file of a directory with its exact bytes: «nothing was touched» is a deepEqual of two snapshots.
const snapshot = async dir => Object.fromEntries(await Promise.all((await readdir(dir)).sort()
  .map(async name => [name, await readFile(path.join(dir, name), 'utf8')])));

async function receiver(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.end('{"result":"stored"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { requests, url: `http://127.0.0.1:${server.address().port}/ingest` };
}

async function fixture(t, { archives = defaults(), files = {}, followers, push = {}, pushTimers } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'antena-session-delete-'));
  const dataDir = path.join(root, 'data'), mediaDir = path.join(root, 'media'), sessions = path.join(dataDir, 'sessions');
  await mkdir(sessions, { recursive: true });
  await mkdir(mediaDir, { recursive: true });
  await writeFile(path.join(mediaDir, 'clip.webm'), 'synthetic media');
  for (const data of archives) {
    await writeFile(path.join(sessions, data.id + '.json'), JSON.stringify(data));
    await writeFile(path.join(sessions, data.id + '.meta.json'), JSON.stringify(meta(data)));
  }
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(sessions, name), text);
  await writeFile(path.join(dataDir, 'session-current.json'),
    JSON.stringify({ id: LIVE, title: 'Live', startedAt: new Date(Date.now() - 60000).toISOString(), events: [], notes: [], goalOffsets: {} }));
  if (followers) await writeFile(path.join(dataDir, 'followers.json'), JSON.stringify(followers));
  const app = await createApp({ dataDir, mediaDir, push, pushTimers, log: () => {} });
  t.after(async () => {
    app.viewers.halt(); await app.youtube.quiescePoll().catch(() => {}); await app.chat.quiesceChat().catch(() => {});
    await app.drainAutoSession().catch(() => {}); await app.drainChatMetrics().catch(() => {});
    await app.session.flush().catch(() => {}); await app.closeHttp().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  // Retention (and so a delete) stays paused until the first push reconciliation has classified every
  // archive; the wired observer itself says when that happened, whatever the machine speed.
  await until(() => app.session.preserveArchived('ready-probe') === false, 'startup reconciliation');
  return { app, base, dataDir, mediaDir, sessions, request,
    del: id => request('DELETE', `/api/sessions/${id}`),
    snapshot: () => snapshot(sessions),
    list: async () => (await request('GET', '/api/sessions')).body.past,
    metricsIds: async () => (await request('GET', '/api/metrics/v1/sessions')).body.sessions.map(s => s.session.id) };
}

test('S1/S3: deleting an archived stream removes its archive and its meta cache, and nothing else', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.list()).map(s => s.id), [NEWER.id, OLDER.id]);
  assert.deepEqual(await f.metricsIds(), [NEWER.id, OLDER.id]);
  const before = await f.snapshot();
  const r = await f.del(NEWER.id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, id: NEWER.id });
  const { [NEWER.id + '.json']: archiveText, [NEWER.id + '.meta.json']: metaText, ...kept } = before;
  assert.ok(archiveText && metaText, 'precondition: the stream had both files');
  assert.deepEqual(await f.snapshot(), kept);   // only its two files are gone; the other stream is byte-identical
  const list = await f.request('GET', '/api/sessions');
  assert.deepEqual(list.body.past.map(s => s.id), [OLDER.id]);
  assert.equal(list.body.current.id, LIVE);
  const summary = await f.request('GET', `/api/session/summary?format=json&id=${NEWER.id}`);
  assert.equal(summary.status, 404);
  assert.deepEqual(summary.body, { error: MSG.unknown });
  assert.deepEqual(await f.metricsIds(), [OLDER.id]);
  assert.equal((await f.request('GET', `/api/metrics/v1/sessions/${NEWER.id}`)).status, 404);
  const again = await f.del(NEWER.id);
  assert.equal(again.status, 404);
  assert.deepEqual(again.body, { error: MSG.unknown });
});

test('S1: a stream whose meta cache is already missing is still deleted', async t => {
  const f = await fixture(t);
  await rm(path.join(f.sessions, NEWER.id + '.meta.json'));
  const r = await f.del(NEWER.id);
  assert.equal(r.status, 200);
  assert.deepEqual(await readdir(f.sessions), [OLDER.id + '.json', OLDER.id + '.meta.json']);
});

test('S4: a deleted stream leaves the «Últimos» history and the media folder as they were', async t => {
  const f = await fixture(t);
  await f.app.latestHistory.flush();
  const history = path.join(f.dataDir, 'latest-history.json');
  const before = await readFile(history, 'utf8');
  assert.equal(JSON.parse(before).entries.follow.user, 'ana', 'precondition: the history was rebuilt from the archives');
  assert.equal((await f.del(NEWER.id)).status, 200);
  await f.app.latestHistory.flush();
  assert.equal(await readFile(history, 'utf8'), before);
  assert.equal((await f.request('GET', '/api/widgets')).body.latestAll.follow.user, 'ana');
  assert.equal(await readFile(path.join(f.mediaDir, 'clip.webm'), 'utf8'), 'synthetic media');
});

test('S3: the thanks cutoff falls back to the newest remaining archive', async t => {
  const blank = entries => ({ lastSync: null, total: null, totalSource: null, knownIds: [], entries, anonymous: [] });
  const entry = (id, name, followedAt) => ({ id, name, followedAt, source: 'offline', thanked: false });
  const f = await fixture(t, { followers: { version: 1, platforms: {
    twitch: blank([entry('early', 'Early', '2026-01-15T12:00:00.000Z'), entry('late', 'Late', '2026-02-20T12:00:00.000Z')]), youtube: blank([]) } } });
  assert.equal((await f.request('PUT', '/api/widgets', { thanks: { platforms: ['twitch'], window: 'lastStream', maxNames: 20 } })).status, 200);
  const names = async () => (await f.request('GET', '/api/widgets')).body.thanks.names.map(n => n.name);
  assert.deepEqual(await names(), ['Late'], 'the cutoff is the end of the newest archive');
  assert.equal((await f.del(NEWER.id)).status, 200);
  assert.deepEqual(await names(), ['Early', 'Late'], 'the cutoff moves to the stream before it');
});

test('S3: unsafe ids are rejected with 400 and nothing changes', async t => {
  const f = await fixture(t);
  const files = await f.snapshot(), list = await f.list();
  for (const id of ['bad.id', 'a%2Fb', '%2e%2e%2fsession-current']) {
    const r = await f.del(id);
    assert.equal(r.status, 400, id);
    assert.deepEqual(r.body, { error: MSG.invalid }, id);
  }
  assert.deepEqual(await f.snapshot(), files);
  assert.deepEqual(await f.list(), list);
  assert.ok((await readdir(f.dataDir)).includes('session-current.json'));
});

test('S3: an unknown id is a 404, and a meta cache without an archive is left alone', async t => {
  const orphan = JSON.stringify({ id: 'orphan-1', title: 'Orphan', events: 0 });
  const f = await fixture(t, { files: { 'orphan-1.meta.json': orphan } });
  const files = await f.snapshot(), list = await f.list();
  for (const id of ['2020-01-01T00-00-00-000Z', 'orphan-1']) {
    const r = await f.del(id);
    assert.equal(r.status, 404, id);
    assert.deepEqual(r.body, { error: MSG.unknown }, id);
  }
  assert.deepEqual(await f.snapshot(), files);
  assert.equal(files['orphan-1.meta.json'], orphan);
  assert.deepEqual(await f.list(), list);
});

test('S2: the current stream cannot be deleted, live or ended, even when an archive with its id exists', async t => {
  const stale = archive({ id: LIVE, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z' }, 'Archived copy');
  const f = await fixture(t, { archives: [...defaults(), stale] });
  const files = await f.snapshot();
  for (const phase of ['live', 'ended but not archived']) {
    if (phase !== 'live') assert.equal((await f.request('POST', '/api/session/end')).status, 200);
    const r = await f.del(LIVE);
    assert.equal(r.status, 409, phase);
    assert.deepEqual(r.body, { error: MSG.current }, phase);
    assert.deepEqual(await f.snapshot(), files, phase);
  }
  assert.equal((await f.request('GET', '/api/session')).body.id, LIVE);
});

test('S2: a stream still being archived cannot be deleted yet', async t => {
  const f = await fixture(t);
  const files = await f.snapshot();
  f.app.session.pendingArchive = { data: { id: NEWER.id }, file: path.join(f.sessions, NEWER.id + '.json'), inFlight: null };
  let r;
  try { r = await f.del(NEWER.id); } finally { f.app.session.pendingArchive = null; }
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { error: MSG.pending });
  assert.deepEqual(await f.snapshot(), files);
});

test('S2: an archive whose metrics still wait for the push export is kept until the export is durable', async t => {
  const protectedStream = archive(NEWER, 'Owed stream');
  const plain = archive(OLDER, 'Plain stream', { meldAutoSession: undefined });
  const open = fs.open;
  let fault = true;
  t.after(() => { fs.open = open; });
  fs.open = async function (file, ...args) {
    if (fault && path.basename(String(file)).startsWith('.push-export.json.')) throw new Error('synthetic queue checkpoint failure');
    return open.call(this, file, ...args);
  };
  const sink = await receiver(t);
  const retries = [];
  const pushTimers = { setTimeout: (fn, ms) => { const task = { fn, ms }; retries.push(task); return task; }, clearTimeout: () => {} };
  const f = await fixture(t, { archives: [protectedStream, plain], push: { url: sink.url, token: TOKEN }, pushTimers });
  await until(() => retries.length, 'the failed queue write schedules its retry');
  const files = await f.snapshot();
  const refused = await f.del(NEWER.id);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: MSG.push });
  assert.deepEqual(await f.snapshot(), files);
  assert.deepEqual(await f.metricsIds(), [NEWER.id], 'the owed stream is still served');
  // The protection belongs to that archive only: an ordinary one is deleted while it is held.
  assert.equal((await f.del(OLDER.id)).status, 200);
  fault = false;
  for (const task of retries.splice(0)) task.fn();
  await until(() => f.app.session.preserveArchived(NEWER.id) === false, 'the queue entry became durable');
  const deleted = await f.del(NEWER.id);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await readdir(f.sessions), []);
  assert.equal((await f.request('GET', `/api/metrics/v1/sessions/${NEWER.id}`)).status, 404);
});

test('S2: when the push observer cannot answer, the archive is kept', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'antena-session-delete-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = path.join(root, 'sessions');
  await mkdir(sessions);
  const data = archive(NEWER, 'Unit stream');
  await writeFile(path.join(sessions, NEWER.id + '.json'), JSON.stringify(data));
  await writeFile(path.join(sessions, NEWER.id + '.meta.json'), JSON.stringify(meta(data)));
  const files = await snapshot(sessions);
  const broken = new Session(root, { preserveArchived: () => { throw new Error('observer down'); } });
  await assert.rejects(broken.deleteArchived(NEWER.id), error => error.status === 409 && error.message === MSG.push);
  assert.deepEqual(await snapshot(sessions), files);
  const free = new Session(root, { preserveArchived: () => false });
  assert.deepEqual(await free.deleteArchived(NEWER.id), { id: NEWER.id });
  assert.deepEqual(await readdir(sessions), []);
});

test('S3: a delete waits for the archive transition queue instead of racing it', async t => {
  const f = await fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const held = f.app.session.withArchiveImport(() => gate);
  const pending = f.del(NEWER.id);
  assert.equal(await Promise.race([pending, sleep(100).then(() => 'waiting')]), 'waiting');
  assert.ok((await readdir(f.sessions)).includes(NEWER.id + '.json'), 'nothing is removed while the queue is held');
  release();
  await held;
  assert.equal((await pending).status, 200);
  assert.equal((await readdir(f.sessions)).includes(NEWER.id + '.json'), false);
});

test('PRESERVE: PUT /api/sessions/:id still renames an archived stream, archive and meta cache together', async t => {
  const f = await fixture(t);
  const r = await f.request('PUT', `/api/sessions/${NEWER.id}`, { title: 'Renamed' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, id: NEWER.id, title: 'Renamed' });
  assert.equal(JSON.parse(await readFile(path.join(f.sessions, NEWER.id + '.json'), 'utf8')).title, 'Renamed');
  assert.equal(JSON.parse(await readFile(path.join(f.sessions, NEWER.id + '.meta.json'), 'utf8')).title, 'Renamed');
  assert.equal((await f.list()).find(s => s.id === NEWER.id).title, 'Renamed');
  const unknown = await f.request('PUT', '/api/sessions/2020-01-01T00-00-00-000Z', { title: 'x' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, MSG.unknown);
});

test('S1/S2 panel: only an archived stream can be deleted; the reason is shown otherwise', () => {
  const reason = model.deleteBlockReason;
  assert.equal(typeof reason, 'function', 'model.ts exports deleteBlockReason');
  assert.equal(reason({ id: 'a' }, 'b'), null);
  assert.equal(reason({ id: 'a' }, undefined), null);
  assert.equal(reason({ id: 'a' }, 'a'), 'Es el directo actual; se podrá borrar cuando empiece otro');
  assert.equal(reason({ id: 'a', pending: true }, 'b'), 'Se podrá borrar cuando termine de archivarse');
  assert.equal(reason({ id: 'a', pending: true }, 'a'), 'Es el directo actual; se podrá borrar cuando empiece otro');
  assert.equal(reason(undefined, 'b'), 'Este directo no está en la lista');
});

test('S1 panel: after a delete the stream that takes its place is selected, else the previous one, else none', () => {
  const next = model.nextSelection;
  assert.equal(typeof next, 'function', 'model.ts exports nextSelection');
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(next(list, 'b'), 'c');
  assert.equal(next(list, 'c'), 'b');
  assert.equal(next(list, 'a'), 'b');
  assert.equal(next([{ id: 'a' }], 'a'), null);
  assert.equal(next([], 'a'), null);
  assert.equal(next(list, 'unknown'), 'a');
  assert.deepEqual(list.map(p => p.id), ['a', 'b', 'c'], 'the list is not modified');
});

// ---------- regression pins from the independent verification ----------
const rawStatus = (f, method, url, headers = {}) => fetch(f.base + url, { method, headers }).then(r => r.status);

test('S3 security: a cross-origin or cross-site DELETE is refused 403 and nothing changes', async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  for (const headers of [{ origin: 'http://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }])
    assert.equal(await rawStatus(f, 'DELETE', `/api/sessions/${OLDER.id}`, headers), 403, JSON.stringify(headers));
  assert.deepEqual(await f.snapshot(), before);
});

test('S3: encoded traversal and other unsafe ids are 400 and nothing changes', async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  for (const id of ['..%2F..%2Fsession-current', 'a%5Cb', 'x%00', 'a%20b', `${OLDER.id}.json`, `..%2Fsessions%2F${OLDER.id}`])
    assert.deepEqual(await f.del(id), { status: 400, body: { error: MSG.invalid } }, id);
  assert.deepEqual(await f.snapshot(), before);
});

test('S3: a second delete is 404, and the summary and the metrics detail are 404 after a delete', async t => {
  const f = await fixture(t);
  assert.equal((await f.del(OLDER.id)).status, 200);
  assert.deepEqual(await f.del(OLDER.id), { status: 404, body: { error: MSG.unknown } });
  assert.equal((await f.request('GET', `/api/session/summary?id=${OLDER.id}`)).status, 404);
  assert.equal((await f.request('GET', `/api/metrics/v1/sessions/${OLDER.id}`)).status, 404);
});

test('S2: two parallel deletes of one id are serialized: one 200, one 404', async t => {
  const f = await fixture(t);
  assert.deepEqual((await Promise.all([f.del(OLDER.id), f.del(OLDER.id)])).map(r => r.status).sort(), [200, 404]);
});

test('S2: a delete that fails after removing the meta file leaves the archive listed with its title', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'antena-del-half-'));
  try {
    await mkdir(path.join(root, 'sessions'));
    const data = { id: 'x1', title: 'T', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T01:00:00Z', events: [], notes: [], goalOffsets: {} };
    await writeFile(path.join(root, 'sessions', 'x1.json'), JSON.stringify(data));
    await writeFile(path.join(root, 'sessions', 'x1.meta.json'), JSON.stringify({ ...data, events: 0 }));
    const s = await new Session(root, { preserveArchived: () => false }).load();
    const unlink = s.io.unlink;
    s.io.unlink = async file => { if (file.endsWith('x1.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return unlink.call(s.io, file); };
    await assert.rejects(s.deleteArchived('x1'), { code: 'EBUSY' });
    assert.deepEqual((await s.list()).map(m => [m.id, m.title]), [['x1', 'T']]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
