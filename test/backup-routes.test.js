'use strict';

// Characterization tests for the backup endpoints: they pin what the HTTP API
// does today (status, JSON shape, permissions, files on disk), so the routes
// can move out of api.js without changing behavior. Written against the code
// BEFORE the move and kept byte-for-byte the same after it.

const app = require('./helpers/app');
const containers = require('../src/docker/containers');
// No Docker here. A no-op if another module already took the function; the
// services treat an unreachable daemon as "container does not exist" anyway.
containers.inspectStatus = async () => ({ exists: false });
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const db = require('../src/db');
const settings = require('../src/services/settings');
const servers = require('../src/services/servers');
const { dataPath } = require('../src/storage/pathGuard');

servers.stopServerUnguarded = async () => {};

const SID = 'srv_routes';
let admin;
let viewer;

const call = (method, path, { body, cookie = admin } = {}) => app.req(method, path, { cookie, body });
const world = () => fs.readFileSync(dataPath('servers', SID, 'level.dat'), 'utf8');
const setWorld = (text) => {
  fs.mkdirSync(dataPath('servers', SID), { recursive: true });
  fs.writeFileSync(dataPath('servers', SID, 'level.dat'), text);
};

/** Long operations answer 202 + taskId; poll the task until it settles. */
async function finish(response) {
  assert.equal(response.status, 202, response.text);
  assert.equal(response.json.ok, true);
  assert.ok(response.json.taskId);
  for (let i = 0; i < 200; i++) {
    const { json } = await call('GET', `/api/tasks/${response.json.taskId}`);
    if (json.task.state !== 'running') return json.task;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('The task did not finish in time.');
}

const createBackup = async (body = {}) => finish(await call('POST', `/api/servers/${SID}/backups`, { body }));

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  await require('../src/services/auth').createUser(
    { username: 'bkviewer', password: 'viewerpass123', role: 'viewer' },
    { actor: 'test' }
  );
  const r = await app.req('POST', '/login', { body: { username: 'bkviewer', password: 'viewerpass123' } });
  viewer = (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
});
test.after(app.stop);
test.beforeEach(() => {
  settings.remove('backup_retention');
  db.run('DELETE FROM backups');
  db.run('DELETE FROM servers');
  fs.rmSync(dataPath('servers', SID), { recursive: true, force: true });
  fs.rmSync(dataPath('backups', SID), { recursive: true, force: true });
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, 'Routes', 'PAPER', 47700, 48700, 'x', 1024, 1536)`,
    SID
  );
  setWorld('world-original');
});

test('POST /servers/:id/backups creates an archive and reports it through the task', async () => {
  const task = await createBackup({ note: 'before the event' });
  assert.equal(task.state, 'done', task.error);
  const row = db.get('SELECT * FROM backups WHERE server_id = ?', SID);
  assert.equal(row.reason, 'manual');
  assert.equal(row.note, 'before the event');
  assert.deepEqual(task.result, { id: row.id, filename: row.filename, size: row.size_bytes });
  assert.ok(fs.existsSync(dataPath(row.rel_path)));
});

test('POST /servers/:id/backups/:backupId/restore brings the saved world back', async () => {
  const { result } = await createBackup();
  setWorld('world-damaged');
  const task = await finish(await call('POST', `/api/servers/${SID}/backups/${result.id}/restore`, { body: {} }));
  assert.deepEqual(task.result, { ok: true });
  assert.equal(world(), 'world-original');
  const reasons = db.all('SELECT reason FROM backups WHERE server_id = ? ORDER BY reason', SID).map((r) => r.reason);
  assert.deepEqual(reasons, ['manual', 'pre-restore'], 'a safety backup was taken first');
});

test('restoring an unknown backup fails in the task and leaves the world alone', async () => {
  const task = await finish(await call('POST', `/api/servers/${SID}/backups/bk_nope/restore`, { body: {} }));
  assert.equal(task.state, 'failed');
  assert.ok(task.error, 'the task carries an error');
  assert.equal(world(), 'world-original');
});

test('GET /backups/:backupId/download sends the archive under its own name', async () => {
  const { result } = await createBackup();
  const r = await call('GET', `/api/backups/${result.id}/download`);
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith('PK'), 'a zip archive');
  assert.ok(r.headers.get('content-disposition').includes(result.filename));
  assert.equal(Number(r.headers.get('content-length')), result.size);
});

test('download answers 404 for an unknown backup and for one missing on disk', async () => {
  const unknown = await call('GET', '/api/backups/bk_nope/download');
  assert.equal(unknown.status, 404);
  const { result } = await createBackup();
  fs.rmSync(dataPath('backups', SID, result.filename));
  const gone = await call('GET', `/api/backups/${result.id}/download`);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.ok, false);
});

test('PATCH and DELETE /backups/:backupId rename and remove the archive', async () => {
  const { result } = await createBackup();
  const renamed = await call('PATCH', `/api/backups/${result.id}`, { body: { filename: 'spawn-finished.zip' } });
  assert.equal(renamed.status, 200);
  assert.deepEqual(Object.keys(renamed.json.backup).sort(), ['created_at', 'filename', 'id', 'reason', 'size_bytes']);
  assert.equal(renamed.json.backup.filename, 'spawn-finished.zip');
  const removed = await call('DELETE', `/api/backups/${result.id}`);
  assert.deepEqual(removed.json, { ok: true, freedBytes: result.size });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM backups').n, 0);
});

test('GET /backups/retention returns the defaults and the panel-wide policy', async () => {
  const r = await call('GET', '/api/backups/retention');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['defaults', 'global', 'ok']);
  assert.deepEqual(r.json.global, r.json.defaults, 'nothing saved yet');
});

test('a viewer cannot create, restore, download, rename, delete or read the policy', async () => {
  const { result } = await createBackup();
  const before = db.get('SELECT COUNT(*) AS n FROM backups').n;
  for (const [method, path] of [
    ['POST', `/api/servers/${SID}/backups`],
    ['POST', `/api/servers/${SID}/backups/${result.id}/restore`],
    ['GET', `/api/backups/${result.id}/download`],
    ['PATCH', `/api/backups/${result.id}`],
    ['DELETE', `/api/backups/${result.id}`],
    ['GET', '/api/backups/retention'],
  ]) {
    const r = await call(method, path, { cookie: viewer, body: method === 'GET' ? undefined : {} });
    assert.equal(r.status, 403, `${method} ${path}`);
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM backups').n, before);
});

test('an unknown server answers 404 on every server-scoped backup route', async () => {
  for (const [method, path] of [
    ['POST', '/api/servers/srv_nope/backups'],
    ['POST', '/api/servers/srv_nope/backups/bk_x/restore'],
    ['GET', '/api/servers/srv_nope/backups/retention'],
  ]) {
    const r = await call(method, path, { body: method === 'GET' ? undefined : {} });
    assert.equal(r.status, 404, `${method} ${path}`);
  }
});
