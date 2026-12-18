'use strict';

// One size limit for the backups of all servers together: what it may delete,
// what it must never delete, and the admin API around it. Sizes are set in the
// database, so the files stay tiny.

const app = require('./helpers/app');
const containers = require('../src/docker/containers');
containers.inspectStatus = async () => ({ exists: false }); // no Docker here
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/db');
const settings = require('../src/services/settings');
const servers = require('../src/services/servers');
const backups = require('../src/services/backups');
const retention = require('../src/services/backupRetention');
const { guardOp } = require('../src/services/opLock');
const { dataPath } = require('../src/storage/pathGuard');

const GB = 1024 ** 3;
let admin;
let operator;

const ids = () => db.all('SELECT id FROM backups ORDER BY id').map((r) => r.id);
const post = (url, body, cookie = admin) => app.req('POST', url, { cookie, body });

function addServer(id, port) {
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES (?, ?, 'PAPER', ?, ?, 'x', 1024, 1536)`,
    id,
    id,
    port,
    port + 1000
  );
}

/** A backup `age` minutes old, with a real file so deletion is checkable. */
function addBackup(id, serverId, { gb = 10, age, reason = 'scheduled' }) {
  const rel = `backups/${serverId}/${id}.zip`;
  fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
  fs.writeFileSync(dataPath(rel), id);
  db.run(
    `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?))`,
    id,
    serverId,
    `${id}.zip`,
    rel,
    gb * GB,
    reason,
    `-${age} minutes`
  );
}

async function login(username, role) {
  const password = 'some-password-123';
  await require('../src/services/auth').createUser({ username, password, role }, { actor: 'test' });
  const r = await app.req('POST', '/login', { body: { username, password } });
  return (r.setCookie || []).map((c) => c.split(';')[0]).join('; ');
}

test.before(async () => {
  await app.start();
  admin = await app.adminCookie();
  operator = await login('totalop', 'operator');
});
test.after(app.stop);
test.beforeEach(() => {
  settings.remove('backup_retention');
  db.run('DELETE FROM backups');
  db.run('DELETE FROM servers');
  fs.rmSync(dataPath('backups'), { recursive: true, force: true });
  addServer('srv_a', 47900);
  addServer('srv_b', 47910);
  // 60 GB: three of 10 GB on each server, interleaved by age.
  addBackup('a1_old', 'srv_a', { age: 60 });
  addBackup('b1_old', 'srv_b', { age: 50 });
  addBackup('a2', 'srv_a', { age: 40 });
  addBackup('b2', 'srv_b', { age: 30 });
  addBackup('a3_new', 'srv_a', { age: 20 });
  addBackup('b3_new', 'srv_b', { age: 10 });
});

test('the gap: the per-server size limit alone lets the servers exceed it together', async () => {
  retention.setGlobal({ maxTotalGb: 30 });
  await backups.applyRetention(['srv_a', 'srv_b']);
  assert.equal(ids().length, 6, '30 GB each is allowed, 60 GB in total');
});

test('off by default: nothing is deleted until an admin sets a limit', async () => {
  assert.equal(retention.panelCapGb(), 0);
  assert.deepEqual(await backups.applyPanelCap(), { deleted: 0, skipped: [] });
  assert.equal(ids().length, 6);
});

test('over the limit, the oldest go first across all servers, files included', async () => {
  retention.setPanelCapGb(40);
  assert.deepEqual(await backups.applyPanelCap(), { deleted: 2, skipped: [] });
  assert.deepEqual(ids(), ['a2', 'a3_new', 'b2', 'b3_new']);
  assert.ok(!fs.existsSync(dataPath('backups/srv_a/a1_old.zip')));
  assert.ok(fs.existsSync(dataPath('backups/srv_a/a2.zip')));
});

test('exactly at the limit nothing is deleted', async () => {
  retention.setPanelCapGb(60);
  assert.equal((await backups.applyPanelCap()).deleted, 0);
});

test('automatic backups go before a manual one, even an older one', async () => {
  db.run("UPDATE backups SET reason = 'manual' WHERE id = 'a1_old'");
  db.run("UPDATE backups SET reason = 'pre-restore' WHERE id = 'b2'");
  retention.setPanelCapGb(40);
  await backups.applyPanelCap();
  assert.deepEqual(ids(), ['a1_old', 'a2', 'a3_new', 'b3_new'], 'b2 (safety), then b1_old (scheduled)');
});

test('the newest backup of every server stays, even when the total is still over the limit', async () => {
  retention.setPanelCapGb(1);
  await backups.applyPanelCap();
  assert.deepEqual(ids(), ['a3_new', 'b3_new']);
});

test('backups kept from a deleted server count and can be trimmed', async () => {
  db.run("UPDATE servers SET deleted_at = datetime('now') WHERE id = 'srv_a'");
  retention.setPanelCapGb(50);
  await backups.applyPanelCap();
  assert.ok(!ids().includes('a1_old'));
});

test('a busy server is skipped, and nothing else is deleted in its place', async () => {
  retention.setPanelCapGb(40); // plans a1_old and b1_old
  let release;
  const busy = guardOp('restore', () => new Promise((r) => (release = r)))('srv_a');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await backups.applyPanelCap(), { deleted: 1, skipped: ['srv_a'] });
  assert.deepEqual(ids(), ['a1_old', 'a2', 'a3_new', 'b2', 'b3_new']);
  release();
  await busy;
});

test('the archive being restored survives, although it is the first in line', async () => {
  const stop = servers.stopServerUnguarded;
  try {
    fs.mkdirSync(dataPath('servers', 'srv_a'), { recursive: true });
    fs.writeFileSync(dataPath('servers', 'srv_a', 'level.dat'), 'saved');
    fs.rmSync(dataPath('backups/srv_a/a1_old.zip'));
    await backups.zipDirectory(dataPath('servers', 'srv_a'), dataPath('backups/srv_a/a1_old.zip'));
    fs.writeFileSync(dataPath('servers', 'srv_a', 'level.dat'), 'live');
    servers.stopServerUnguarded = async () => {};
    retention.setPanelCapGb(1);
    // The restore's safety backup triggers the limit while a1_old is in use.
    await backups.restoreBackup('srv_a', 'a1_old', { actor: 'admin' });
    assert.equal(fs.readFileSync(dataPath('servers', 'srv_a', 'level.dat'), 'utf8'), 'saved');
    assert.ok(ids().includes('a1_old'));
  } finally {
    servers.stopServerUnguarded = stop;
  }
});

test('a new backup applies the limit by itself', async () => {
  fs.mkdirSync(dataPath('servers', 'srv_b'), { recursive: true });
  fs.writeFileSync(dataPath('servers', 'srv_b', 'level.dat'), 'world');
  retention.setPanelCapGb(40);
  const made = await backups.createBackup('srv_b', { actor: 'admin' });
  // 60 GB plus a few bytes: three of the 10 GB archives have to go.
  assert.deepEqual(ids().sort(), ['a3_new', 'b2', 'b3_new', made.id].sort());
});

test('API: preview deletes nothing, apply removes only what the preview listed', async () => {
  const preview = await post('/api/backups/total-limit/preview', { maxPanelGb: 40 });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.backups, 2);
  assert.equal(preview.json.bytes, 20 * GB);
  assert.deepEqual([...preview.json.ids].sort(), ['a1_old', 'b1_old']);
  assert.equal(ids().length, 6);
  assert.equal(retention.panelCapGb(), 0, 'a preview saves nothing');

  const saved = await post('/api/backups/total-limit', { maxPanelGb: 40 });
  assert.deepEqual(saved.json, { ok: true, maxPanelGb: 40 });
  const applied = await post('/api/backups/total-limit/apply', { ids: ['a1_old'] });
  assert.deepEqual(applied.json, { ok: true, deleted: 1, skipped: 0 });
  assert.ok(ids().includes('b1_old'));

  const now = await app.req('GET', '/api/backups/total-limit', { cookie: admin });
  assert.deepEqual(now.json, { ok: true, maxPanelGb: 40, usedBytes: 50 * GB });
});

test('API: bad values are refused and the saved limit stays', async () => {
  retention.setPanelCapGb(40);
  for (const body of [
    { maxPanelGb: -1 },
    { maxPanelGb: 1.5 },
    { maxPanelGb: null },
    { maxPanelGb: '' },
    {},
    { x: 1 },
  ]) {
    assert.equal((await post('/api/backups/total-limit', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(retention.panelCapGb(), 40);
});

test('API: only an admin can see, change, preview or apply the limit', async () => {
  for (const url of ['', '/preview', '/apply']) {
    assert.equal((await post(`/api/backups/total-limit${url}`, { maxPanelGb: 1 }, operator)).status, 403);
  }
  assert.equal((await app.req('GET', '/api/backups/total-limit', { cookie: operator })).status, 403);
  assert.equal(ids().length, 6);
});

test('the other retention settings and the total limit do not overwrite each other', () => {
  retention.setPanelCapGb(40);
  retention.setGlobal({ keepManual: 7 });
  retention.setServer('srv_a', { keepManual: 3 });
  assert.equal(retention.panelCapGb(), 40);
  retention.setPanelCapGb(50);
  assert.equal(retention.globalConfig().keepManual, 7);
  assert.equal(retention.effective('srv_a').keepManual, 3);
});
