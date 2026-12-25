# Lead Desk: Incident Write-up

I took over Lead Desk and worked through the six reported problems. For each one I reproduced the problem, found the cause, fixed it with a small change, and added a regression test. Every test fails on the original code (`5f0bd3d`) and passes after the fix. Migrations 001 to 003 were already applied in production, so I did not edit them.

## How I worked

I used an AI assistant for a first pass at the fixes, then audited it:

- I re-ran the new tests against a clean checkout of `5f0bd3d` to confirm each one fails for the right reason.
- I reverted each fix on its own to confirm that only its own test breaks.
- I ran the suite with `TZ=UTC`, `TZ=Asia/Kolkata` and `TZ=America/Los_Angeles` so no test depends on the machine's time zone.
- I removed changes that weren't tied to a reported problem. One example is two speculative indexes I couldn't justify with `EXPLAIN QUERY PLAN`.

The first set of fixes landed in one session. The commits after `0553678` are the audit and clean-up.

## Summary

| # | Problem | Root cause | Fix |
|---|---|---|---|
| 1 | Late-night leads missing from the summary | The window start had no UTC offset. Lambda runs in UTC, not IST as the README claims. | Explicit `+05:30` on both ends of the window |
| 2 | "Leads today" drops to zero | The counter lived in process memory | Count from the database, using IST day bounds |
| 3 | Slow leads list | N+1 queries over a roughly 10 ms network database | One JOIN query |
| 4 | Sales manager sees Accounts leads | Managers had no team filter, and the `:id` routes had no scope check at all | Scope managers by team and scope every `:id` route |
| 5 | Notes empty after migration | Migration 003 had `IS NOT NULL` where it needed `IS NULL` | New backfill migration 004 |
| 6 | Duplicate emails and leads | No uniqueness, and the email was sent before the insert | Unique index, and claim the row before sending |

## 1. Late-night leads missing from the morning summary

**Symptom:** "Leads that come in late at night are missing from the next morning's summary."

**How I found it:** The README says the Lambda clock is IST, but I wasn't willing to trust that, so I ran the digest window logic on the original code in a temporary worktree of `5f0bd3d`, forcing a UTC clock:

```bash
TZ=UTC node --input-type=module -e "import { digestWindow } from './server/lib/digest.js'; const w = digestWindow(new Date('2026-05-10T09:00:00+05:30')); console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));"
```

Output:

```json
{"ymd":"2026-05-09","start":"2026-05-09T00:00:00.000Z","end":"2026-05-09T18:29:59.999Z"}
```

The window should start at `2026-05-08T18:30:00.000Z`, which is midnight IST. It started at `00:00Z`, which is 05:30 IST. The end was correct.

**Root cause:** In `server/lib/digest.js:8`, the start was built as `new Date(`${ymd}T00:00:00`)` with no offset, so JavaScript read it in the server's local time. The end on the next line had `+05:30`, and that mismatch is the clue. The README says the Lambda clock is IST, but Lambda actually runs in UTC in every region. On a UTC server the start slid 5.5 hours late, so any lead between 00:00 and 05:30 IST fell outside the window. That is why the problem was "late at night", and why it never showed on a laptop in India.

**Fix:** I added one helper, `istDayBounds(date)`, in `digest.js`. It builds both the start and end with an explicit `+05:30`, and `digestWindow()` now uses it. I chose this over setting `TZ=Asia/Kolkata` in the Lambda config, because a config setting hides the bug and the next runtime or test without it would break again. The code is now correct whatever the server's time zone.

**Test:** `digest includes leads received between 00:00 and 05:30 IST even when server runs in UTC`. It runs in a `TZ=UTC` child process, so it fails the same way on an IST laptop. On the original code it failed with `2026-05-09T00:00:00.000Z !== 2026-05-08T18:30:00.000Z`.

**Tradeoffs:** IST is hardcoded. That is safe because it has no daylight saving and the app has one region. Supporting several time zones would need a per-client time zone setting.

## 2. "Leads today" counter drops to zero in production

**Symptom:** "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

**How I found it:** The README says Lambda runs several copies of the API, and idle copies are frozen and later shut down. I then read `server/app.js` and found the counter in a plain variable. To prove it, I created two `createApp()` instances sharing one database, submitted a lead through instance A, and read `/api/stats` from instance B. It returned 0.

**Root cause:** `server/app.js:13-14, 53-57, 62-64` kept `leadsToday` and `counterDay` in process memory. Memory is not shared between Lambda copies, and a cold start resets it, so the number depended on which copy answered. The day rollover also used `toDateString()`, which uses the server's local time (UTC on Lambda). There was a second bug: the old counter only reset inside `POST /api/leads`. Even with a single instance, `/api/stats` kept showing yesterday's count until the next lead arrived.

**Fix:** I removed the in-memory state. `GET /api/stats` now counts the leads whose `created_at` falls inside `istDayBounds(clock())`, so the database is the single source of truth. `POST /api/leads` also stamps `created_at` from the same `clock()`, so writes and counts agree and tests can inject a fake clock. I preferred this to adding Redis or a cache, because that would mean new infrastructure for a problem SQLite already solves.

**Test:** Two tests:
- `stats leadsToday persists across separate app instances sharing the same database` failed on the original with `0 !== 2`.
- `stats leadsToday uses IST day boundaries even when server runs in UTC` failed with `0 !== 1`.

**Tradeoffs:** This runs a `COUNT(*)` on every stats poll, and the dashboard polls every 10 seconds. That is fine for a few hundred rows. At larger scale I would check an index on `created_at` with `EXPLAIN QUERY PLAN`, or keep a per-day counter row.

## 3. Leads list takes several seconds to load

**Symptom:** "The leads list takes several seconds to load now that we have a few hundred leads."

**How I found it:** The README says every query to the hosted database costs about 10 ms. So I counted queries instead of timing anything. The regression test seeds 60 leads and records 92 queries on the original code. The seeded dev database has 400 leads, which works out to about 800 queries, and at roughly 10 ms each that is about 8 seconds. Counting queries also doesn't depend on how fast my laptop is.

**Root cause:** `server/app.js:72-76` ran an N+1 loop. It made one query for the leads, then for every lead one query for the owner's name and one `COUNT(*)` query for its notes.

**Fix:** One query. It uses `LEFT JOIN users` for the owner name and a `LEFT JOIN` on a grouped subquery (`SELECT lead_id, COUNT(*) ... GROUP BY lead_id`) for the note counts. I also added `migrations/006_notes_lead_index.sql`, an index on `notes(lead_id)`. `EXPLAIN QUERY PLAN` shows SQLite using it for the grouping and for the notes lookup on the detail page. I deliberately did not add the two indexes on `leads` that I first drafted. The plan showed that one of them ignored `owner_id` and did not avoid the sort, and at this size they add complexity without a measurable gain. Parallelising the per-lead queries would still send about 800 round trips, so it wasn't a real option.

**Test:** `GET /api/leads fetches leads, owner names and note counts in a constant number of queries`. It asserts on the query count (2 or fewer, including the auth lookup) and never on wall-clock time, so it can't be flaky. On the original code it got 92, and after the fix it gets 2.

**Tradeoffs:** There is still no pagination, and the list still selects `leads.*`, including `message`, which the table doesn't show. Both are cheap follow-ups but outside this report.

## 4. Sales manager can see Accounts leads

**Symptom:** "A sales manager says she can see leads that belong to the Accounts team."

**How I found it:** In a worktree of `5f0bd3d`, I seeded the database (`Seeded 5 users and 400 leads.`), started the server on port 4199, and asked for the leads as sales manager Ravi Menon (`x-user-id: 2`):

```bash
curl -s -H "x-user-id: 2" http://127.0.0.1:4199/api/leads
```

It returned all 400 leads: 266 sales and 134 accounts. These included Accounts leads such as `{"id":1,"name":"Aarav Kapoor","team":"accounts"}`. While reading `app.js` I also noticed that the detail and add-note routes never apply the scope rules at all.

**Root cause:** There were two gaps:
- `server/lib/access.js:6` gave managers the same `1 = 1` filter as admins, so they saw every team.
- `server/app.js:82` (`GET /api/leads/:id`) and `:99` (`POST /api/leads/:id/notes`) looked a lead up by id only. Anyone signed in, whatever their role, could read or annotate any lead by guessing its number. This was the same leak the report describes, in a place that fixing the list alone would not have closed.

**Fix:** Managers are now limited to `leads.team = ?` in `leadScope()`. I added a small `findScopedLead()` that reuses the same scope rule, and used it on both `:id` routes. A lead that doesn't exist or is out of scope returns `404`, not `403`, so a caller can't tell which ids exist in another team.

**Test:** Two tests, `managers can only view and annotate leads belonging to their own team` and `members can only view and annotate their own or unassigned leads within their team`. Between them they cover the admin, both managers and both members, with positive and negative cases, on the list, the detail and the add-note routes. On the original code the manager list returned `[2, 1]` instead of `[1]`, and a member got `200` instead of `404`.

**Tradeoffs:** Scoping is applied route by route. A future route has to remember to call `leadScope()` or `findScopedLead()`. A repository layer that always applies the scope would be safer.

## 5. Notes show up empty after migration 003

**Symptom:** "After the latest database migration, the notes on every lead show up empty."

**How I found it:** I started by checking the obvious: running `migrate` on a fresh database gave `{"total_notes":0,"null_content":0}`. That is no help, because a fresh database has no notes, so it can't show the bug. Two setups do:
- The seeded database (`node server/seed.js`) gave `{"total_notes":399,"null_content":399}`. Every note had an empty `content`.
- An upgrade simulation applied `001` and `002`, inserted a note, then applied `003`. The note came back as `[{"id":1,"body":"Follow-up note","content":null}]`.

**Root cause:** `server/migrations/003_notes_content.sql:4` runs `UPDATE notes SET content = body WHERE content IS NOT NULL;`. The line before it has just added `content`, which is `NULL` for every row, so the `WHERE` matches nothing. The condition is the wrong way round and the copy never happens. The notes API reads `notes.content`, so every old note showed up blank. `server/seed.js:35` also only wrote `body`, so freshly seeded notes had the same problem.

**Fix:** I did not touch `003`. The README is explicit that a migration that has run in production must never be edited, and the runner never re-runs applied files, so editing it would have fixed nothing in production and left fresh and live databases different. I added `004_backfill_notes_content.sql` instead: `UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;`. It only touches rows that are actually missing content, so it's safe to run twice and it never overwrites a note written after 003. I also fixed `seed.js` to write both columns.

**Test:** `migrations backfill notes.content from notes.body without rewriting applied migration 003`. It failed on the original with `null !== 'Original note text'`. I also checked that the migration is safe to run twice, on both a fresh database and an upgraded one that mixes old and new notes.

**Tradeoffs:** The old `body` column stays, as the migration comment says it will. Dropping it needs a later migration once nothing reads or writes it.

## 6. Duplicate thank-you emails and duplicate leads

**Symptom:** "Some people get our thank-you message twice, and their lead shows up twice in the list."

**How I found it:** The README says mobile users on slow connections often tap Send more than once, so I simulated that. In a worktree of `5f0bd3d` I started the app on an in-memory database with a short delay in the mailer, to mimic a real email call, and fired two requests at once with the same `submission_id`:

```json
{"responses":[{"status":201,"body":{"id":1}},{"status":201,"body":{"id":2}}],"leads_count":2,"outbox_count":2}
```

Both requests created a lead, and both sent an email.

**Root cause:** Two things combined. `submission_id` was added in `001_init.sql:18` with no unique constraint, so the database accepted duplicates. And `server/app.js:43-51` sent the email first and inserted the lead after, so both taps got through the check before either finished. A "select first, insert after" check would still race, especially across several Lambda copies. Only the database can enforce this safely.

**Fix:**
- `005_unique_submission_id.sql` adds a partial unique index on `leads(submission_id)` where it is not null. Leads without a `submission_id` are unaffected. Duplicates that already exist keep their earliest row (`MIN(id)`). The later rows get their `submission_id` cleared instead of being deleted, so no lead data or notes are lost and the migration can't fail on the foreign key.
- `POST /api/leads` now claims the submission first with `INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`. If nothing was inserted, it returns `200 { id, duplicate: true }` and sends no email. Only the request that wins the insert sends the thank-you and returns `201`. I kept the response shape and status for new leads.
- The Send button is disabled while a request is in flight. That is a courtesy, and the server-side guarantee doesn't depend on it. The form already makes one `submission_id` per page load and only gets a new one after a successful send.

**Test:** Three tests:
- `concurrent duplicate submission_id creates only one lead and sends only one thank-you email` uses `Promise.all` plus a sequential retry. On the original it failed with `[201, 201]` instead of `[200, 201]`.
- `unique submission_id migration preserves existing duplicate rows and referencing notes` failed because the second row kept `'dup-sub'`.
- `multiple leads without submission_id are still allowed` makes sure the new index doesn't block leads that have no id.

**Tradeoffs:** This gives at-most-once email. If `mailer.send` throws after the row is claimed, the API returns 500 and the form shows an error. A retry with the same `submission_id` returns `200 duplicate`, so the user sees success but no thank-you email goes out. I accepted that to guarantee nobody gets two emails. I did not delete the row on failure, because a provider timeout may still have delivered the email. The proper fix is a transactional outbox: save the lead and a pending-email row in the same transaction, and have a worker send and retry until the row is marked sent. I left that out because it adds a worker and a table, which is more than a bug fix.

## Tooling note

I changed the `test` script in `package.json` from `node --test test/` to `node --test test/*.test.js`. On Node 24 on Windows the directory form failed with `MODULE_NOT_FOUND`. The glob form works on Node 22 and 24. This isn't one of the six bugs. It's only there so `npm test` runs on my machine and on a reviewer's.

## Known limitations (not changed, outside the six reports)

- `x-user-id` is not real authentication. Anyone can act as any user by changing the header.
- `POST /api/internal/digest` is unauthenticated, so any caller can trigger the summary email. It should require a secret and be idempotent per date.
- `GET /api/stats` is unauthenticated and counts leads across both teams.
- The public `POST /api/leads` has no rate limit or CAPTCHA.
- `GET /api/leads` has no pagination.
- The thank-you email is at-most-once (see incident 6).

## How to verify

```bash
npm install
npm test        # 14 tests; also run with TZ=UTC, TZ=Asia/Kolkata, TZ=America/Los_Angeles
npm run seed    # sample data for trying the app
```