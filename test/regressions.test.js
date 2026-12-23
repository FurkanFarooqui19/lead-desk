import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function runInTimezone(tz, code) {
  const scriptUrl = new URL('../server/lib/digest.js', import.meta.url).href;
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', code.replaceAll('__DIGEST_URL__', scriptUrl)],
    {
      cwd: ROOT,
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    },
  );
  return JSON.parse(output.trim());
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

// Bug 1: Late-night IST leads (00:00–05:30 IST) were missed when server TZ is UTC.
test('digest includes leads received between 00:00 and 05:30 IST even when server runs in UTC', () => {
  const result = runInTimezone(
    'UTC',
    `
    import { openDb, migrate } from './server/db.js';
    import { runDigest, digestWindow } from '__DIGEST_URL__';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);
    // 2026-05-10 09:00 IST (03:30 UTC) => digest covers 2026-05-09 IST
    const now = new Date('2026-05-10T09:00:00.000+05:30');
    const win = digestWindow(now);

    const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    insert.run('Before Window', 'before@mail.example', 'msg', new Date('2026-05-08T23:59:59.999+05:30').toISOString());
    insert.run('Start Boundary', 'start@mail.example', 'msg', new Date('2026-05-09T00:00:00.000+05:30').toISOString());
    insert.run('Late Night IST', 'night@mail.example', 'msg', new Date('2026-05-09T02:15:00.000+05:30').toISOString());
    insert.run('End Boundary', 'end@mail.example', 'msg', new Date('2026-05-09T23:59:59.999+05:30').toISOString());
    insert.run('After Window', 'after@mail.example', 'msg', new Date('2026-05-10T00:00:00.000+05:30').toISOString());

    const digest = await runDigest(db, createMailer(db, { delayMs: 0 }), now);
    console.log(JSON.stringify({
      date: digest.date,
      start: win.start.toISOString(),
      end: win.end.toISOString(),
      emails: digest.leads.map((l) => l.email),
    }));
    `,
  );

  assert.equal(result.date, '2026-05-09');
  assert.equal(result.start, '2026-05-08T18:30:00.000Z');
  assert.equal(result.end, '2026-05-09T18:29:59.999Z');
  assert.deepEqual(result.emails, [
    'start@mail.example',
    'night@mail.example',
    'end@mail.example',
  ]);
});

// Bug 2: Leads today counter must come from the database in IST, not per-instance memory.
test('stats leadsToday persists across separate app instances sharing the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const fixedNow = () => new Date('2026-05-10T12:00:00.000+05:30');

  // Seed one lead from yesterday (IST) and one from earlier today (IST) directly in DB.
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Yesterday',
    'y@mail.example',
    'old',
    new Date('2026-05-09T23:59:59.000+05:30').toISOString(),
  );
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Early Today',
    'e@mail.example',
    'new',
    new Date('2026-05-10T01:00:00.000+05:30').toISOString(),
  );

  // Simulate two separate Lambda instances sharing the same database.
  const appA = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: fixedNow });
  const appB = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: fixedNow });
  const serverA = await new Promise((resolve) => {
    const s = appA.listen(0, () => resolve(s));
  });
  const serverB = await new Promise((resolve) => {
    const s = appB.listen(0, () => resolve(s));
  });

  try {
    const urlA = `http://127.0.0.1:${serverA.address().port}`;
    const urlB = `http://127.0.0.1:${serverB.address().port}`;

    const postRes = await fetch(`${urlA}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Midday', email: 'm@mail.example', message: 'hi' }),
    });
    assert.equal(postRes.status, 201);

    // A fresh instance (cold start / other replica) must see both leads created today.
    const statsB = await fetch(`${urlB}/api/stats`).then((r) => r.json());
    assert.equal(statsB.leadsToday, 2);
  } finally {
    await closeServer(serverA);
    await closeServer(serverB);
  }
});

test('stats leadsToday uses IST day boundaries even when server runs in UTC', () => {
  const result = runInTimezone(
    'UTC',
    `
    import { openDb, migrate } from './server/db.js';
    import { createApp } from './server/app.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);
    // 2026-05-10 02:00 IST is still 2026-05-09 20:30 UTC
    const now = new Date('2026-05-10T02:00:00.000+05:30');
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now });
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;

    db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
      'Prev IST Day', 'prev@mail.example', 'm', new Date('2026-05-09T23:55:00.000+05:30').toISOString()
    );
    db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
      'Curr IST Day', 'curr@mail.example', 'm', new Date('2026-05-10T00:10:00.000+05:30').toISOString()
    );

    const stats = await fetch(base + '/api/stats').then((r) => r.json());
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    console.log(JSON.stringify(stats));
    `,
  );

  assert.equal(result.leadsToday, 1);
});

// Bug 3: GET /api/leads had an N+1 query pattern (1 + 2N round trips).
test('GET /api/leads fetches leads, owner names and note counts in a constant number of queries', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

  for (let i = 0; i < 60; i++) {
    const ownerId = i % 2 === 0 ? 2 : null;
    const { lastInsertRowid } = insertLead.run(
      `Lead ${i}`,
      `lead${i}@mail.example`,
      'Hello',
      'sales',
      ownerId,
      new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
    );
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(lastInsertRowid, 2, `Note ${n}`, `Note ${n}`);
    }
  }

  let queryCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };

  try {
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 60);
    // 1 query for requireUser + 1 query for the leads list = 2 total (not 122).
    assert.ok(queryCount <= 2, `Expected <= 2 queries, got ${queryCount}`);

    // Verify joined values are still accurate.
    const latest = res.body[0]; // i = 59 => owner null, 59 % 3 = 2 notes
    assert.equal(latest.owner_name, null);
    assert.equal(latest.notes_count, 2);

    const owned = res.body[1]; // i = 58 => owner User 2, 58 % 3 = 1 note
    assert.equal(owned.owner_name, 'User 2');
    assert.equal(owned.notes_count, 1);
  } finally {
    t.db.prepare = origPrepare;
  }
});

// Bug 4: Managers could see leads belonging to other teams (and detail/notes lacked scoping).
test('managers can only view and annotate leads belonging to their own team', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

  const salesLead = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Quote', team: 'sales' },
  });
  const accountsLead = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
  });

  // Admin: sees, reads, and annotates leads across both teams
  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.status, 200);
  assert.deepEqual(
    adminList.body.map((l) => l.id).sort(),
    [salesLead.body.id, accountsLead.body.id].sort(),
  );
  assert.equal((await t.request(`/api/leads/${salesLead.body.id}`, { userId: 1 })).status, 200);
  assert.equal((await t.request(`/api/leads/${accountsLead.body.id}`, { userId: 1 })).status, 200);
  assert.equal(
    (await t.request(`/api/leads/${salesLead.body.id}/notes`, { method: 'POST', userId: 1, body: { text: 'Admin sales note' } })).status,
    201,
  );
  assert.equal(
    (await t.request(`/api/leads/${accountsLead.body.id}/notes`, { method: 'POST', userId: 1, body: { text: 'Admin accounts note' } })).status,
    201,
  );

  // Sales manager: allowed on sales, blocked on accounts (list, detail, notes)
  const salesList = await t.request('/api/leads', { userId: 2 });
  assert.equal(salesList.status, 200);
  assert.deepEqual(salesList.body.map((l) => l.id), [salesLead.body.id]);
  assert.equal((await t.request(`/api/leads/${salesLead.body.id}`, { userId: 2 })).status, 200);
  assert.equal(
    (await t.request(`/api/leads/${salesLead.body.id}/notes`, { method: 'POST', userId: 2, body: { text: 'Sales note' } })).status,
    201,
  );
  assert.equal((await t.request(`/api/leads/${accountsLead.body.id}`, { userId: 2 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${accountsLead.body.id}/notes`, { method: 'POST', userId: 2, body: { text: 'Blocked' } })).status,
    404,
  );

  // Accounts manager: allowed on accounts, blocked on sales (list, detail, notes)
  const accountsList = await t.request('/api/leads', { userId: 3 });
  assert.equal(accountsList.status, 200);
  assert.deepEqual(accountsList.body.map((l) => l.id), [accountsLead.body.id]);
  assert.equal((await t.request(`/api/leads/${accountsLead.body.id}`, { userId: 3 })).status, 200);
  assert.equal(
    (await t.request(`/api/leads/${accountsLead.body.id}/notes`, { method: 'POST', userId: 3, body: { text: 'Accounts note' } })).status,
    201,
  );
  assert.equal((await t.request(`/api/leads/${salesLead.body.id}`, { userId: 3 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${salesLead.body.id}/notes`, { method: 'POST', userId: 3, body: { text: 'Blocked' } })).status,
    404,
  );
});

test('members can only view and annotate their own or unassigned leads within their team', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });
  addUser(t.db, { id: 6, role: 'member', team: 'accounts' });
  addUser(t.db, { id: 7, role: 'member', team: 'accounts' });

  const insert = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)');
  const salesOwn = Number(insert.run('Sales Own', 'so@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
  const salesUnassigned = Number(insert.run('Sales Free', 'su@mail.example', 'Hi', 'sales', null).lastInsertRowid);
  const salesOther = Number(insert.run('Sales Other', 'sot@mail.example', 'Hi', 'sales', 5).lastInsertRowid);
  const acctOwn = Number(insert.run('Acct Own', 'ao@mail.example', 'Hi', 'accounts', 6).lastInsertRowid);
  const acctUnassigned = Number(insert.run('Acct Free', 'au@mail.example', 'Hi', 'accounts', null).lastInsertRowid);
  const acctOther = Number(insert.run('Acct Other', 'aot@mail.example', 'Hi', 'accounts', 7).lastInsertRowid);

  // Sales member (4): own + unassigned sales allowed; other sales & all accounts blocked
  const salesList = await t.request('/api/leads', { userId: 4 });
  assert.deepEqual(salesList.body.map((l) => l.id).sort(), [salesOwn, salesUnassigned].sort());
  for (const id of [salesOwn, salesUnassigned]) {
    assert.equal((await t.request(`/api/leads/${id}`, { userId: 4 })).status, 200);
    assert.equal(
      (await t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 4, body: { text: 'OK' } })).status,
      201,
    );
  }
  for (const id of [salesOther, acctOwn, acctUnassigned, acctOther]) {
    assert.equal((await t.request(`/api/leads/${id}`, { userId: 4 })).status, 404);
    assert.equal(
      (await t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 4, body: { text: 'Blocked' } })).status,
      404,
    );
  }

  // Accounts member (6): own + unassigned accounts allowed; other accounts & all sales blocked
  const acctList = await t.request('/api/leads', { userId: 6 });
  assert.deepEqual(acctList.body.map((l) => l.id).sort(), [acctOwn, acctUnassigned].sort());
  for (const id of [acctOwn, acctUnassigned]) {
    assert.equal((await t.request(`/api/leads/${id}`, { userId: 6 })).status, 200);
    assert.equal(
      (await t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 6, body: { text: 'OK' } })).status,
      201,
    );
  }
  for (const id of [acctOther, salesOwn, salesUnassigned, salesOther]) {
    assert.equal((await t.request(`/api/leads/${id}`, { userId: 6 })).status, 404);
    assert.equal(
      (await t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 6, body: { text: 'Blocked' } })).status,
      404,
    );
  }
});

// Bug 5: Migration 003 left notes.content NULL for every pre-existing note.
test('migrations backfill notes.content from notes.body without rewriting applied migration 003', async () => {
  const db = openDb(':memory:');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'lead-desk-mig-'));

  try {
    // Simulate production DB that already ran 001 and 002 with existing notes.
    const migDir = join(ROOT, 'server', 'migrations');
    for (const file of ['001_init.sql', '002_notes.sql']) {
      fs.copyFileSync(join(migDir, file), join(tmpDir, file));
    }
    migrate(db, tmpDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const { lastInsertRowid: leadId } = db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('Lead', 'lead@mail.example', 'Msg', 'sales');
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
      leadId,
      1,
      'Original note text',
    );

    // Apply 003 alone (matching production state right before our fix).
    fs.copyFileSync(join(migDir, '003_notes_content.sql'), join(tmpDir, '003_notes_content.sql'));
    migrate(db, tmpDir);

    // Now apply all migrations including our new backfill migration.
    migrate(db, migDir);

    const row = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
    assert.equal(row.content, 'Original note text');
    assert.equal(row.body, 'Original note text');

    // Also verify the API returns the backfilled note text.
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
        headers: { 'x-user-id': '1' },
      });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.notes[0].text, 'Original note text');
    } finally {
      await closeServer(server);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Bug 6: Double-submit with the same submission_id created duplicate leads and sent duplicate emails.
test('concurrent duplicate submission_id creates only one lead and sends only one thank-you email', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  const payload = {
    name: 'Double Tapper',
    email: 'double@mail.example',
    message: 'Please call me',
    submission_id: 'sub-12345',
  };

  const [res1, res2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  const statuses = [res1.status, res2.status].sort();
  assert.deepEqual(statuses, [200, 201]);
  assert.equal(res1.body.id, res2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  // Subsequent retry with the same submission_id is also idempotent.
  const res3 = await t.request('/api/leads', { method: 'POST', body: payload });
  assert.equal(res3.status, 200);
  assert.equal(res3.body.id, res1.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});

test('unique submission_id migration preserves existing duplicate rows and referencing notes', async () => {
  const db = openDb(':memory:');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'lead-desk-dup-'));

  try {
    const migDir = join(ROOT, 'server', 'migrations');
    for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
      fs.copyFileSync(join(migDir, file), join(tmpDir, file));
    }
    migrate(db, tmpDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const insertLead = db.prepare(
      'INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)',
    );
    const { lastInsertRowid: firstId } = insertLead.run('Dup', 'd@mail.example', 'Hi', 'sales', 'dup-sub');
    const { lastInsertRowid: secondId } = insertLead.run('Dup', 'd@mail.example', 'Hi', 'sales', 'dup-sub');
    db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
      secondId,
      1,
      'Note on older duplicate',
      'Note on older duplicate',
    );

    // Apply all migrations including the unique submission_id index.
    migrate(db, migDir);

    const rows = db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { id: Number(firstId), submission_id: 'dup-sub' },
      { id: Number(secondId), submission_id: null },
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(secondId).n, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multiple leads without submission_id are still allowed', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  const res1 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'One', email: 'one@mail.example', message: 'First' },
  });
  const res2 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Two', email: 'two@mail.example', message: 'Second' },
  });
  assert.equal(res1.status, 201);
  assert.equal(res2.status, 201);
  assert.notEqual(res1.body.id, res2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
});
