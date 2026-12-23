# Lead Desk Incidents

Summary of the six reported production issues, how each was reproduced and traced, its root cause, the fix applied, and the regression test backing it up.

> All fixes were kept small and local. Migrations `001`–`003` were left untouched because they have already run in production.

---

## 1. Late-night leads missing from the next morning's summary

**Report:** "Leads that come in late at night are missing from the next morning's summary."

**How I found it:**
Reviewed `server/lib/digest.js` alongside the production note in `README.md` (AWS Lambda in `ap-south-1`). In `digestWindow()`, `end` specified an explicit `+05:30` offset, while `start` omitted the offset and relied on the runtime's local timezone.

**Root cause:**
```js
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```
The comment assumed Lambda in Mumbai (`ap-south-1`) runs in IST, so local midnight would equal IST midnight. In reality, AWS Lambda defaults to UTC (`TZ=UTC`) regardless of region. In UTC, `${ymd}T00:00:00` evaluates to `00:00:00Z` (**05:30 IST**), silently dropping every lead received between **00:00:00 and 05:29:59 IST**.

**Fix:**
- Extracted a shared `istDayBounds(date)` helper in `server/lib/digest.js` that computes both `start` (`${ymd}T00:00:00.000+05:30`) and `end` (`${ymd}T23:59:59.999+05:30`) explicitly in IST regardless of server timezone.
- Reused `istDayBounds()` in both `digestWindow()` and `GET /api/stats`.

**Regression test (`test/regressions.test.js`):**
- `digest includes leads received between 00:00 and 05:30 IST even when server runs in UTC` runs `digestWindow`/`runDigest` in a child Node process with `TZ=UTC` (so it reproduces even on an IST laptop).
- Before fix: `start` was `2026-05-09T00:00:00.000Z` instead of `2026-05-08T18:30:00.000Z` (failed).
- After fix: passes and includes the `00:00`, `02:15`, and `23:59:59.999` IST leads while excluding adjacent days.

---

## 2. "Leads today" counter sometimes drops back to zero in production

**Report:** "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

**How I found it:**
Read `server/app.js` and the Lambda deployment notes in `README.md`. The dashboard counter was stored in closure variables (`let leadsToday = 0; let counterDay = clock().toDateString();`) inside `createApp()`.

**Root cause:**
Two problems:
1. **Per-instance in-memory state:** Lambda runs multiple concurrent instances and recycles idle ones. Any cold start or request routed to another instance starts with `leadsToday = 0` (or only counts leads that specific instance processed).
2. **Local-timezone day boundary:** `clock().toDateString()` uses the server's local timezone (UTC on Lambda vs. IST locally) and only resets when a new `POST /api/leads` arrives, not when `GET /api/stats` is called after midnight.

**Fix:**
- Removed the in-memory `leadsToday` and `counterDay` variables from `server/app.js`.
- Updated `GET /api/stats` to query SQLite directly for leads created within the current IST day using `istDayBounds(clock())`.
- Updated `POST /api/leads` to write `created_at` using `clock().toISOString()` so writes and stats always use the same clock source (and identical UTC ISO-8601 format).

**Regression tests (`test/regressions.test.js`):**
- `stats leadsToday persists across separate app instances sharing the same database` (before fix: fresh instance returned `0` instead of `2`).
- `stats leadsToday uses IST day boundaries even when server runs in UTC` (before fix: returned `0` instead of `1` at `02:00 IST`).
- After fix: both pass.

---

## 3. Leads list takes several seconds to load with a few hundred leads

**Report:** "The leads list takes several seconds to load now that we have a few hundred leads."

**How I found it:**
Inspected `GET /api/leads` in `server/app.js` alongside the README note that every SQLite query is a ~10 ms network round trip in production.

**Root cause:**
Classic **N+1 query pattern**: `GET /api/leads` fetched all leads in 1 query, then looped over every row in JavaScript running up to 2 extra queries per lead (`SELECT name FROM users WHERE id = ?` and `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?`). With 400 leads, that issued up to ~801 sequential queries (~8 seconds at 10 ms/query).

**Fix:**
- Replaced the loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and a grouped subquery `LEFT JOIN (SELECT lead_id, COUNT(*) AS notes_count FROM notes GROUP BY lead_id) n ON n.lead_id = leads.id`, returning `COALESCE(n.notes_count, 0) AS notes_count`.
- Added supporting indexes in `server/migrations/006_indexes.sql` (`notes(lead_id)`, `leads(created_at)`, `leads(team, owner_id)`).

**Regression test (`test/regressions.test.js`):**
- `GET /api/leads fetches leads, owner names and note counts in a constant number of queries` wraps `db.prepare` across 60 leads with owners and notes.
- Before fix: executed **92 queries** (failed `<= 2` assertion).
- After fix: executes **2 queries** total (1 auth lookup + 1 leads query) and returns accurate `owner_name` and `notes_count`.

---

## 4. Sales manager can see leads belonging to the Accounts team

**Report:** "A sales manager says she can see leads that belong to the Accounts team."

**How I found it:**
Read `server/lib/access.js` and checked every lead endpoint in `server/app.js`.

**Root cause:**
Two authorization gaps:
1. In `server/lib/access.js`, `leadScope()` grouped `manager` with `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`), ignoring the manager's team.
2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` fetched leads solely by `id` without applying `leadScope(req.user)`, allowing any authenticated user to read or annotate another team's/member's lead by ID.

**Fix:**
- Restricted `manager` in `leadScope()` to `{ where: 'leads.team = ?', params: [user.team] }`.
- Added a small `findScopedLead(idParam, user, columns)` helper in `server/app.js` that enforces `leadScope(req.user)` on both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when a lead is missing, invalid, or outside the user's scope (avoiding leaking whether inaccessible IDs exist).

**Regression tests (`test/regressions.test.js`):**
- `managers can only view and annotate leads belonging to their own team` (before fix: sales manager saw `[accountsId, salesId]`).
- `members cannot view or annotate leads assigned to other members or teams` (before fix: detail endpoint returned `200` instead of `404`).
- After fix: both pass.

---

## 5. Notes on every lead show up empty after the latest migration

**Report:** "After the latest database migration, the notes on every lead show up empty."

**How I found it:**
Inspected `server/migrations/003_notes_content.sql`, `server/seed.js`, and the migration rules in `README.md`.

**Root cause:**
`003_notes_content.sql` added the `content` column (initialized to `NULL` for existing rows) and then ran:
```sql
UPDATE notes SET content = body WHERE content IS NOT NULL;
```
The `NULL` check was inverted — because `content` was `NULL` on every existing row, the `UPDATE` matched zero rows. Since `GET /api/leads/:id` reads `notes.content AS text`, all pre-existing notes displayed empty. Additionally, `server/seed.js` still inserted only `body`, leaving freshly seeded databases with `content = NULL`.

**Fix:**
- Left `003_notes_content.sql` untouched (since migrations `001`–`003` have already been applied in production).
- Added `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;
  ```
- Updated `server/seed.js` to populate both `body` and `content` on new seeded notes.

**Regression test (`test/regressions.test.js`):**
- `migrations backfill notes.content from notes.body without rewriting applied migration 003` applies `001`–`002`, inserts a note, applies `003` (simulating production), then runs the remaining migrations and checks both SQLite and `GET /api/leads/:id`.
- Before fix: `row.content` was `null`.
- After fix: `row.content` and API `notes[0].text` both equal `'Original note text'`.

---

## 6. Duplicate thank-you emails and duplicate leads on double-submit

**Report:** "Some people get our thank-you message twice, and their lead shows up twice in the list."

**How I found it:**
Checked `POST /api/leads` in `server/app.js`, `server/migrations/001_init.sql`, and `web/src/EnquiryForm.jsx`. The frontend already sends a per-submission UUID in `submission_id`, but the backend never enforced uniqueness and sent the email before inserting the lead.

**Root cause:**
1. `leads.submission_id` had no `UNIQUE` constraint/index, so repeated or concurrent requests with the same `submission_id` inserted duplicate rows.
2. `mailer.send()` ran *before* `INSERT INTO leads`, so even with a unique constraint, concurrent or retried requests would send multiple thank-you emails.
3. The Submit button in `EnquiryForm.jsx` stayed enabled while the request was in flight, making accidental double-taps easy on slow mobile connections.

**Fix:**
- Added `server/migrations/005_unique_submission_id.sql` with a partial unique index `ON leads(submission_id) WHERE submission_id IS NOT NULL` (allowing multiple leads with `NULL` `submission_id`). Before creating the index, it clears `submission_id` on any later duplicate rows instead of deleting them, preserving existing data and any referencing notes.
- Updated `POST /api/leads` to claim the submission atomically first with `INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`:
  - Empty/whitespace `submission_id` values are normalized to `null`.
  - When `changes === 0`, the existing lead ID is returned with HTTP `200` (`{ id, duplicate: true }`) and **no email is sent**.
  - Only the single winning insert calls `mailer.send()` and returns HTTP `201`.
  - Also trimmed `email` consistently before both email sending and DB insertion, and guarded `name`/`email`/`message`/`text` against non-string payloads.
- Updated `web/src/EnquiryForm.jsx` to disable the Send button while a submission is in flight (keeping the same `submissionId` if a request fails so a retry remains idempotent).

*(Tradeoff note: claiming before emailing strictly prevents duplicate thank-you emails under concurrency across Lambda instances. If an external email provider later fails transiently, the next step would be an async outbox/retry worker rather than reverting to send-before-insert.)*

**Regression tests (`test/regressions.test.js`):**
- `concurrent duplicate submission_id creates only one lead and sends only one thank-you email` fires two concurrent requests plus a retry (before fix: returned `[201, 201]`, inserted 2 leads, and queued 2 emails).
- `unique submission_id migration preserves existing duplicate rows and referencing notes` (before fix: duplicate `submission_id` remained).
- `multiple leads without submission_id are still allowed`.
- After fix: all pass.

---

## Tooling note

On Node.js 24 on Windows, `npm test` (`node --test test/`) failed with `MODULE_NOT_FOUND` on the directory path. Updated `package.json` to `"test": "node --test test/*.test.js"` so `npm test` runs cleanly across Node 22.13+/24 and platforms.
