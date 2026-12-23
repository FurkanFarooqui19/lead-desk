# Lead Desk Incidents

Six reported production issues, traced to their root causes at commit `5f0bd3d` and backed by regression tests that fail before the fix and pass after. Migrations `001`–`003` were not edited because they already ran in production.

---

## 1. Late-night leads missing from the morning summary

- **Symptom:** "Leads that come in late at night are missing from the next morning's summary."
- **How I found it:** Checked out original commit `5f0bd3d` in a temporary worktree and ran `digestWindow()` with `TZ=UTC`:
  ```bash
  TZ=UTC node --input-type=module -e "import { digestWindow } from './server/lib/digest.js'; const w = digestWindow(new Date('2026-05-10T09:00:00+05:30')); console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));"
  ```
  Output: `{"ymd":"2026-05-09","start":"2026-05-09T00:00:00.000Z","end":"2026-05-09T18:29:59.999Z"}` — `start` is `05:30 IST` instead of `00:00 IST` (`2026-05-08T18:30:00.000Z`).
- **Root cause:** `server/lib/digest.js:8` parsed `new Date(`${ymd}T00:00:00`)` with no timezone offset, while line 9 used `+05:30`. The README states *"the API runs on AWS Lambda in the Mumbai region (ap-south-1), so the server clock is in IST"* — **that claim is wrong**: AWS Lambda runs in UTC regardless of region. In UTC, the start boundary moved forward 5.5 hours, dropping leads received between `00:00:00` and `05:29:59 IST`.
- **Fix:** Added a shared `istDayBounds(date)` helper in `server/lib/digest.js` with explicit `+05:30` offsets on both `start` and `end`, reused by `digestWindow()` and `GET /api/stats`. Preferred over setting `TZ=Asia/Kolkata` in Lambda config because code stays correct in any runtime or test environment.
- **Test:** `test/regressions.test.js` — `digest includes leads received between 00:00 and 05:30 IST even when server runs in UTC`. Runs in a `TZ=UTC` child process so it reproduces even on an IST laptop. Failed at `5f0bd3d` (`2026-05-09T00:00:00.000Z !== 2026-05-08T18:30:00.000Z`); passes after.
- **Tradeoffs / Not done:** Hardcodes IST (`+05:30`, no DST), which matches the single-region requirement. Multi-timezone support would need per-tenant timezone config and `Intl`.

---

## 2. "Leads today" counter resets to zero in production

- **Symptom:** "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."
- **How I found it:** Read `server/app.js` alongside the README notes on concurrent, recyclable Lambda instances. Created two `createApp()` instances sharing one SQLite database, submitted a lead to instance A, and read `GET /api/stats` from instance B — it returned `0`.
- **Root cause:** `server/app.js:13-14`, `53-57`, `62-64` stored `leadsToday` and `counterDay` in process memory and rolled over using `clock().toDateString()`. Memory is not shared across Lambda instances and resets on cold starts. `toDateString()` also uses server-local timezone (UTC on Lambda). Even with a single instance, the old counter only reset on `POST /api/leads`, so `/api/stats` kept showing yesterday's count until the next lead arrived.
- **Fix:** Removed the in-memory variables. `GET /api/stats` now queries SQLite directly for leads created inside `istDayBounds(clock())`, and `POST /api/leads` stamps `created_at` with `clock().toISOString()` so writes and stats share the same clock and UTC ISO format. Preferred over an external cache (Redis/DynamoDB) to avoid adding infrastructure when SQLite is already the source of truth.
- **Test:** `test/regressions.test.js` — `stats leadsToday persists across separate app instances sharing the same database` (failed at `5f0bd3d`: `0 !== 2`) and `stats leadsToday uses IST day boundaries even when server runs in UTC` (failed at `5f0bd3d`: `0 !== 1`). Both pass after.
- **Tradeoffs / Not done:** Runs a `COUNT(*)` query on every `/api/stats` poll (10-second interval). Fine at hundreds of rows; at large scale, verify a `leads(created_at)` index with `EXPLAIN QUERY PLAN` or maintain a daily counter table.

---

## 3. Leads list takes several seconds to load

- **Symptom:** "The leads list takes several seconds to load now that we have a few hundred leads."
- **How I found it:** Read `GET /api/leads` in `server/app.js` and counted `db.prepare()` calls. The regression test seeds 60 leads and counts 92 queries on the original code; the seeded dev database has 400 leads, which gives about 800 queries; at roughly 10 ms per hosted-SQLite round trip that is about 8 seconds.
- **Root cause:** `server/app.js:72-76` ran an N+1 loop: 1 query for leads, then per lead up to 1 query for `users.name` and 1 query for `COUNT(*) FROM notes`.
- **Fix:** Replaced the loop with one SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and a grouped subquery `LEFT JOIN (SELECT lead_id, COUNT(*) AS notes_count FROM notes GROUP BY lead_id) n ON n.lead_id = leads.id`. Added `server/migrations/006_notes_lead_index.sql` (`idx_notes_lead_id`) after verifying with `EXPLAIN QUERY PLAN` that SQLite uses it as a covering index for `GROUP BY lead_id` and to seek `notes WHERE lead_id = ?` on detail views. Speculative `leads(created_at)` and `leads(team, owner_id)` indexes were removed (`idx_leads_team_owner` ignored `owner_id` and did not avoid sorting). Preferred one SQL query over parallelizing per-lead queries because query count is the real bottleneck.
- **Test:** `test/regressions.test.js` — `GET /api/leads fetches leads, owner names and note counts in a constant number of queries`. Asserts on query count (`<= 2`, including auth), not wall-clock time. Failed at `5f0bd3d` (`got 92`); passes after (`2`).
- **Tradeoffs / Not done:** No pagination yet, and the list query still selects `leads.*` (including `message`, which the table doesn't render).

---

## 4. Sales manager can see Accounts leads

- **Symptom:** "A sales manager says she can see leads that belong to the Accounts team."
- **How I found it:** In a temporary worktree of `5f0bd3d`, seeded a fresh DB (`node server/seed.js` → `Seeded 5 users and 400 leads.`), started `node server/index.js` on port `4199`, and queried as sales manager Ravi Menon (`x-user-id: 2`):
  ```bash
  curl -s -H "x-user-id: 2" http://127.0.0.1:4199/api/leads
  ```
  It returned all `400` leads (`{"accounts":134,"sales":266}`), including Accounts leads such as `{"id":1,"name":"Aarav Kapoor","team":"accounts"}` and `{"id":4,"name":"Kavya Reddy","team":"accounts"}`. Reading `server/app.js` also showed `GET /api/leads/:id` and `POST /api/leads/:id/notes` never called `leadScope()`.
- **Root cause:**
  1. `server/lib/access.js:6` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager`.
  2. `server/app.js:82` (`GET /api/leads/:id`) and `:99` (`POST /api/leads/:id/notes`) looked up leads only by `id` without applying `leadScope(req.user)`.
- **Fix:** Restricted `manager` in `leadScope()` to `leads.team = ?`. Added `findScopedLead()` in `server/app.js` and used it on both `:id` routes, returning `404` for missing or out-of-scope leads so callers cannot probe whether an ID exists in another team (preferred over `403` to avoid ID enumeration).
- **Test:** `test/regressions.test.js` — `managers can only view and annotate leads belonging to their own team` and `members can only view and annotate their own or unassigned leads within their team`. Covers admin, both managers, and both members (positive and negative) across list, detail, and notes. Failed at `5f0bd3d` (manager list `[2, 1]` vs `[1]`; member detail `200` vs `404`); passes after.
- **Tradeoffs / Not done:** Authorization is applied per route rather than through a repository wrapper; future routes must remember to call `findScopedLead()` or `leadScope()`.

---

## 5. Notes show up empty after migration 003

- **Symptom:** "After the latest database migration, the notes on every lead show up empty."
- **How I found it:** In a temporary worktree of `5f0bd3d`, running `migrate(db)` alone on a fresh DB returns `{"total_notes":0,"null_content":0}` (no rows exist yet, so that alone does not show the bug). Both seeded and upgraded DBs do reproduce it:
  - Seeded DB (`node server/seed.js`, then `SELECT count(*) AS n FROM notes` and `WHERE content IS NULL`): `{"total_notes":399,"null_content":399}`.
  - Upgraded DB (applied `001_init.sql` and `002_notes.sql`, inserted `Follow-up note`, then applied `003_notes_content.sql` and ran `SELECT id, body, content FROM notes`): `[{"id":1,"body":"Follow-up note","content":null}]`.
- **Root cause:** `server/migrations/003_notes_content.sql:4` ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because line 3 just added `content` as `NULL` for every row, the update matched zero rows. `GET /api/leads/:id` reads `notes.content AS text`. Separately, `server/seed.js:35` inserted only `body`.
- **Fix:** Left `003_notes_content.sql` untouched and added idempotent forward migration `server/migrations/004_backfill_notes_content.sql` (`UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;`). Updated `server/seed.js` to populate both `body` and `content`. Preferred a new migration over editing `003` because `schema_migrations` never re-runs already-applied files.
- **Test:** `test/regressions.test.js` — `migrations backfill notes.content from notes.body without rewriting applied migration 003`. Failed at `5f0bd3d` (`null !== 'Original note text'`); passes after. Verified idempotent on both fresh DBs and upgraded DBs with mixed pre-/post-`003` notes.
- **Tradeoffs / Not done:** Legacy `body` column is kept as planned; dropping it requires a future migration once nothing writes or reads it.

---

## 6. Duplicate thank-you emails and duplicate leads

- **Symptom:** "Some people get our thank-you message twice, and their lead shows up twice in the list."
- **How I found it:** In a temporary worktree of `5f0bd3d`, started `createApp()` on an in-memory DB with `createMailer(db, { delayMs: 25 })` and sent two concurrent `POST /api/leads` requests via `Promise.all` with `submission_id: "same-sub-1"`. Output:
  ```json
  {"responses":[{"status":201,"body":{"id":1}},{"status":201,"body":{"id":2}}],"leads_count":2,"outbox_count":2}
  ```
- **Root cause:** `server/migrations/001_init.sql:18` defined `submission_id TEXT` with no unique constraint, and `server/app.js:43-51` awaited `mailer.send()` *before* inserting into `leads`. Even a `SELECT`-then-insert check would race across concurrent requests or Lambda instances.
- **Fix:**
  - Added `server/migrations/005_unique_submission_id.sql` with a partial unique index `ON leads(submission_id) WHERE submission_id IS NOT NULL`. Existing duplicate rows keep `MIN(id)` and have `submission_id` cleared on later rows instead of deleting them (preserving data and any referencing notes under `PRAGMA foreign_keys = ON`).
  - Changed `POST /api/leads` to claim atomically first with `INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING` (normalizing empty/whitespace `submission_id` to `null`). If `changes === 0`, it returns `200 { id, duplicate: true }` and sends no email; only the winning insert calls `mailer.send()` and returns `201 { id }`.
  - Disabled the submit button in `web/src/EnquiryForm.jsx` while a request is in flight. The form already generates one `submission_id` per form load (`useState(() => crypto.randomUUID())`) and rotates it only on success.
- **Test:** `test/regressions.test.js` — `concurrent duplicate submission_id creates only one lead and sends only one thank-you email` (uses `Promise.all` plus sequential retry; failed at `5f0bd3d`: `[201, 201]` vs `[200, 201]`), `unique submission_id migration preserves existing duplicate rows and referencing notes` (failed at `5f0bd3d`: second row kept `'dup-sub'`), and `multiple leads without submission_id are still allowed`. All pass after.
- **Tradeoffs / Not done:** **At-most-once welcome email:** if `mailer.send()` throws after the row is claimed, the lead stays saved and retries return `200 { id, duplicate: true }` without resending the email. We deliberately do not delete the row on failure (a provider timeout can still deliver email) or send before insert (which causes duplicates). With more time, use a transactional outbox table so the lead and email job commit together and a worker retries sending.

---

## Tooling note

Updated `package.json` from `"test": "node --test test/"` to `"test": "node --test test/*.test.js"` because Node 24 on Windows threw `MODULE_NOT_FOUND` on the trailing-slash directory path.

## Known limitations

- **`x-user-id` is not real authentication:** callers can impersonate any user by changing the header.
- **`POST /api/internal/digest` is unauthenticated:** any network caller can trigger the daily summary email (should require a secret/IAM auth and ideally be idempotent per date).
- **`GET /api/stats` is global and unauthenticated:** returns the combined lead count across both Sales and Accounts to anyone.
- **No rate limiting or CAPTCHA** on the public `POST /api/leads` endpoint.
- **No pagination** on `GET /api/leads`.
- **At-most-once welcome email** on `POST /api/leads` (see Bug 6 tradeoff above).
