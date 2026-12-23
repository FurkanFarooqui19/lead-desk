import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { istDayBounds, runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  function findScopedLead(idParam, user, columns = '*') {
    const leadId = Number(idParam);
    if (!Number.isInteger(leadId) || leadId <= 0) return null;
    const scope = leadScope(user);
    return (
      db
        .prepare(`SELECT ${columns} FROM leads WHERE leads.id = ? AND (${scope.where})`)
        .get(leadId, ...scope.params) ?? null
    );
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    const cleanMessage = typeof message === 'string' ? message.trim() : '';
    if (!cleanName || !cleanEmail.includes('@') || !cleanMessage) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const cleanSubmissionId =
      typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;

    // Claim the submission atomically in the database before sending email so
    // concurrent or retried requests with the same submission_id never duplicate work.
    const insertResult = db
      .prepare(
        `INSERT INTO leads (name, email, phone, message, team, submission_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`,
      )
      .run(cleanName, cleanEmail, phone ?? null, cleanMessage, leadTeam, cleanSubmissionId, clock().toISOString());

    if (insertResult.changes === 0) {
      const existing = db
        .prepare('SELECT id FROM leads WHERE submission_id = ?')
        .get(cleanSubmissionId);
      return res.status(200).json({ id: existing.id, duplicate: true });
    }

    await mailer.send({
      to: cleanEmail,
      subject: 'Thanks for your enquiry',
      body: `Hi ${cleanName}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
    });

    res.status(201).json({ id: Number(insertResult.lastInsertRowid) });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayBounds(clock());
    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?')
      .get(start.toISOString(), end.toISOString());
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT leads.*, users.name AS owner_name, COALESCE(n.notes_count, 0) AS notes_count
         FROM leads
         LEFT JOIN users ON users.id = leads.owner_id
         LEFT JOIN (
           SELECT lead_id, COUNT(*) AS notes_count
           FROM notes
           GROUP BY lead_id
         ) n ON n.lead_id = leads.id
         WHERE ${scope.where}
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const lead = findScopedLead(req.params.id, req.user);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const lead = findScopedLead(req.params.id, req.user, 'leads.id');
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
