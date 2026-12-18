'use strict';

// Live demo of the extracted backups module. Runs the real Express app on a
// throwaway data folder: no Docker, no real server, nothing outside the temp dir.
// Every step goes over HTTP through routes/backups.js.
//
//   node scripts/reengineering/demo.js           walk through the steps and exit
//   node scripts/reengineering/demo.js --serve   then keep the panel open

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-demo-'));
process.env.DATA_DIR = dir;
process.env.SESSION_SECRET = 'demo-session-secret-0123456789abcdef';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

require('../../src/db/migrate').migrate();
const db = require('../../src/db');
const { createApp } = require('../../src/web/app');

const PORT = Number(process.env.DEMO_PORT || 25599);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = { username: 'admin', password: 'demo-password-123' };
const level = path.join(dir, 'servers', 'srv_demo', 'level.dat');
const show = (title, value) => console.log(`\n> ${title}\n  ${value}`);
let cookie = '';

async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    redirect: 'manual',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie },
    body: body && JSON.stringify(body),
  });
  const set = res.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  const type = res.headers.get('content-type') || '';
  return {
    status: res.status,
    json: type.includes('json') ? await res.json() : null,
    size: Number(res.headers.get('content-length')),
  };
}

async function finish({ json }) {
  for (;;) {
    const { task } = (await call('GET', `/api/tasks/${json.taskId}`)).json;
    if (task.state === 'failed') throw new Error(task.error);
    if (task.state === 'done') return task.result;
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function main() {
  const server = await new Promise((resolve) => {
    const s = createApp().listen(PORT, '127.0.0.1', () => resolve(s));
  });
  await call('POST', '/setup', USER);
  db.run(
    `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
     VALUES ('srv_demo', 'Demo', 'PAPER', 47800, 48800, 'x', 1024, 1536)`
  );
  fs.mkdirSync(path.dirname(level), { recursive: true });
  fs.writeFileSync(level, 'good world');

  show('World before the backup', fs.readFileSync(level, 'utf8'));
  const backup = await finish(await call('POST', '/api/servers/srv_demo/backups', { note: 'Demo backup' }));
  show('POST /api/servers/srv_demo/backups', `${backup.filename} (${backup.size} bytes)`);
  const file = await call('GET', `/api/backups/${backup.id}/download`);
  show('GET /api/backups/:id/download', `HTTP ${file.status}, ${file.size} bytes`);
  fs.writeFileSync(level, 'broken world');
  show('World after the damage', fs.readFileSync(level, 'utf8'));
  await finish(await call('POST', `/api/servers/srv_demo/backups/${backup.id}/restore`, {}));
  show('POST .../restore, world now', fs.readFileSync(level, 'utf8'));
  const kinds = db.all('SELECT reason FROM backups ORDER BY created_at').map((r) => r.reason);
  show('Archives in the database', kinds.join(', '));

  // Part two: one size limit for the backups of all servers. The archives are tiny
  // files whose size is set to 10 GB in the database, so the demo needs no disk space.
  const GB = 1024 ** 3;
  ['Survival', 'Creative', 'Modded'].forEach((name, s) => {
    const id = `srv_${name.toLowerCase()}`;
    db.run(
      `INSERT INTO servers (id, display_name, type, port_game, port_rcon, rcon_password_cipher, heap_mb, container_memory_mb)
       VALUES (?, ?, 'PAPER', ?, ?, 'x', 1024, 1536)`,
      id,
      name,
      47810 + s,
      48810 + s
    );
    fs.mkdirSync(path.join(dir, 'backups', id), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const filename = `${name}-${i}.zip`;
      fs.writeFileSync(path.join(dir, 'backups', id, filename), 'demo');
      db.run(
        `INSERT INTO backups (id, server_id, filename, rel_path, size_bytes, reason, created_at)
         VALUES (?, ?, ?, ?, ?, 'scheduled', datetime('now', ?))`,
        `bk_${name}_${i}`,
        id,
        filename,
        `backups/${id}/${filename}`,
        10 * GB,
        `-${(4 - i) * 24 - s} hours`
      );
    }
  });
  // The two small backups above can share a second; make their order certain.
  db.run("UPDATE backups SET created_at = datetime(created_at, '-1 minute') WHERE id = ?", backup.id);
  const used = async () => `${Math.round((await call('GET', '/api/backups/total-limit')).json.usedBytes / GB)} GB`;
  await call('POST', '/api/backups/retention', { maxTotalGb: 30 });
  show('Per-server limit 30 GB, yet all servers together use', await used());
  const { json: plan } = await call('POST', '/api/backups/total-limit/preview', { maxPanelGb: 55 });
  show('Preview of a 55 GB total limit (nothing deleted)', plan.ids.join(', '));
  if (!process.argv.includes('--serve')) {
    await call('POST', '/api/backups/total-limit', { maxPanelGb: 55 });
    const done = (await call('POST', '/api/backups/total-limit/apply', { token: plan.token })).json;
    show('Limit applied', `${done.deleted} backups deleted, ${await used()} used, every server keeps its newest one`);
  }

  if (process.argv.includes('--serve')) {
    show('Panel is open, Ctrl+C to stop', `${BASE}  login: ${USER.username}  password: ${USER.password}`);
    return;
  }
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
