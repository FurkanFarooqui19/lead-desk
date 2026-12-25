# AI Chat Transcripts

I used AI tools while working on this assignment. The transcripts below are copied as they appeared, with no edits.

Tools used:
- Antigravity (Gemini) for the code changes, the audit and the INCIDENTS.md updates

---

## Session 1: First pass at the fixes (Antigravity)

Software Developer Intern

Assignment

www.marketingmojito.com →
WHYARE YOU
DOING THIS?
Take over an existing app, find out why it misbehaves, fix it, and
explain what you found.
You will take over Lead Desk, a small app that collects enquiries
from websites, lists them for a sales team and sends a daily
summary.
Its users have reported six problems. Your job is to fix them.
Get the code: github.com/devmojito/lead-desk
You can use any AI tools you like.
Objective
Brief
CONQUER THE
CHALLENGE
Stack: React frontend, Node.js (Express) API, SQLite database. It runs
on your machine with no accounts or paid services.
Reported problems
1 "Leads that come in late at night are missing from the next
morning's summary."
2 "The Leads today counter sometimes drops back to zero on the
live site. It works fine on the developer's laptop."
3 "The leads list takes several seconds to load now that we have a
few hundred leads."
4 "A sales manager says she can see leads that belong to the
Accounts team."
5 "After the latest database migration, the notes on every lead
show up empty."
6 "Some people get our thank-you message twice, and their lead
shows up twice in the list."
For each problem
Find the cause and fix it.
Add a test that fails before your fix and passes after it.
Write it up in INCIDENTS.md : how you found it, what caused it and
how you fixed it.
Setup steps and production notes are in the README.
The Assignment: Fix Lead Desk
FOLLOWTHE
INSTRUCTIONS
Did you find the real cause of each problem?
Does a test back up each fix?
Are your changes small and easy to read?
Does INCIDENTS.md explain your thinking clearly?
1. Repository
A public GitHub repository with your fixes and tests, forked or
cloned from github.com/devmojito/lead-desk.
2. Files in the repository
INCIDENTS.md
TRANSCRIPT.md with your AI chat transcripts, unedited. Share links
are fine.
3. Commits
Commit at least every 30 minutes and keep your full history.
4. Tests
All tests pass with the commands in the README.
Focus Areas
Submission Guidelines
FOLLOWTHE
INSTRUCTIONS
1. Fix the app as it is. Do not rewrite it.
2. Do the work yourself.
3. Use clean, secure coding practices.
Recommended time: about 5 hours. Submit within 48 hours of
receiving this brief.
This assignment is for assessment only and is not related to any live
client project.
Email Subject: Assignment submission for Software Developer
Internship at Marketing Mojito
Send your repository link and resume to hr@marketingmojito.com
LET'S SEEWHAT
YOU GOT
GOOD LUCK!
Instructions
Important Note

help me to complete this assigment



0553678 Document incidents, root causes and fixes in INCIDENTS.md
af4b5fe Add regression tests for all six reported bugs
8ed4cdf Fix stats persistence, N+1 query, lead scoping and idempotency
43fbb80 Add migrations for notes backfill, unique submission IDs and indexes
7b3e172 Scope managers to their team in lead access policy
1742820 Compute IST day boundaries explicitly in digest helper
0fa207d Fix test script glob for Node 24 on Windows


---

## Session 2: Audit of my fixes (Antigravity)

You are a senior backend engineer reviewing and hardening my fixes for the "Lead Desk" take-home assignment (React + Express + node:sqlite). The grading criteria are: (1) real root cause for each of 6 bugs, (2) a test that fails before the fix and passes after, (3) small, easy-to-read changes, (4) a clear INCIDENTS.md. The brief says "fix the app as it is, do not rewrite it" and "use clean, secure coding practices".

Context from the README that matters:
- Production is AWS Lambda ap-south-1. Several copies run concurrently, and idle copies are frozen.
- The README claims the server clock is IST. Lambda is actually UTC, so do not rely on server-local time anywhere.
- The DB is a hosted SQLite service, ~10 ms per query, so query COUNT matters more than query complexity.
- The form is embedded on client sites, and mobile users double-tap Send.
- Migrations 001-003 already ran in production, so never edit them. Only add new ones.

The six bugs: (1) late-night leads missing from the morning digest, (2) "Leads today" resets to 0 in production, (3) the leads list is slow, (4) a sales manager sees Accounts leads, (5) notes are empty after migration 003, (6) duplicate thank-you emails and duplicate leads.

Work in this order. Do not skip steps.

STEP 1 - AUDIT, NO EDITS YET
Run `git log --oneline` and `git diff <original-commit>..HEAD`. For each bug, report in a table: the root cause (cite file and line), whether my current fix addresses that root cause or only the symptom, and any change in my diff that is NOT needed for one of the six bugs (scope creep). Flag specifically:
- speculative indexes that I can't justify with EXPLAIN QUERY PLAN,
- extra input hardening unrelated to a reported bug,
- anything that changes the public API behavior without need.

STEP 2 - VERIFY THE TESTS ARE HONEST
- Create a git worktree of the original commit, copy my test file into it, and run it. Show that each test fails for the RIGHT reason.
- For each fix, revert only that fix on my branch and show that only its own test fails (mutation check).
- Run the whole suite under TZ=UTC, TZ=Asia/Kolkata and TZ=America/Los_Angeles. No test may depend on the machine's time zone.
- Confirm the bug 3 test asserts on query COUNT (not wall-clock time), so it isn't flaky.
- Confirm the bug 6 test covers concurrent same-submission_id requests (Promise.all), not only sequential ones.

STEP 3 - SPECIFIC CHECKS
- Bug 6: if mailer.send fails after the row is claimed, a retry returns duplicate and the customer never gets the email. Propose the smallest sensible handling, or document it as an accepted at-most-once tradeoff. Also check that the migration that de-duplicates old rows keeps the EARLIEST row (MIN(id)), and that the form generates ONE submission_id per form load, not per click.
- Bug 4: confirm GET /api/leads/:id and POST /api/leads/:id/notes enforce the same scope as the list. Test as a manager, a member and an admin, across both teams.
- Bug 5: confirm the new migration is idempotent and works both on an upgraded DB and a fresh DB.
- Bug 2: confirm "today" is computed from explicit IST bounds in the DB, not from process memory or server-local time.

STEP 4 - MINIMIZE
Propose a minimal diff: remove or justify everything flagged in Step 1. Show me the proposed changes first and apply them only after I say "apply". One commit per bug, with messages in the style "fix(digest): use explicit IST bounds for yesterday's window".

STEP 5 - INCIDENTS.md
For each incident write: Symptom, How I found it (the actual reproduction steps I can run), Root cause (cite file and line), Fix (and why this over the alternatives), Test, Tradeoffs/Not done. Add a short "Known limitations" section (x-user-id header is not real auth, /api/internal/digest is unauthenticated, the stats endpoint is global). Keep it concise and in plain language.

STEP 6 - TEACH ME
For each bug, give me 3 likely interview questions with strong answers, including "what would you do differently with more time?". Then quiz me on one bug at a time.

Rules:
- Never edit migrations 001-003.
- Never fabricate commit timestamps or edit history.
- Do not rewrite the app or add dependencies.
- If you are unsure about something, say so instead of guessing.




| Mutation reverted | Result | Failing test(s) |
| --- | --- | --- |
| Bug 1: remove `+05:30` from `digestWindow` `start` | `exit=1` (1 fail) | `digest includes leads received between 00:00 and 05:30 IST even when server runs in UTC` |
| Bug 2: revert `/api/stats` to in-memory counter | `exit=1` (2 fail) | `stats leadsToday persists across separate app instances sharing the same database`, `stats leadsToday uses IST day boundaries even when server runs in UTC` |
| Bug 3: revert `GET /api/leads` to N+1 loop | `exit=1` (1 fail) | `GET /api/leads fetches leads, owner names and note counts in a constant number of queries` |
| Bug 4a: revert `manager` scope in `access.js` | `exit=1` (1 fail) | `managers can only view and annotate leads belonging to their own team` |
| Bug 4b: revert `findScopedLead()` on `:id` routes | `exit=1` (2 fail) | `managers can only view and annotate leads belonging to their own team`, `members cannot view or annotate leads assigned to other members or teams` |
| Bug 5: hide `004_backfill_notes_content.sql` | `exit=1` (1 fail) | `migrations backfill notes.content from notes.body without rewriting applied migration 003` |
| Bug 6a: hide `005_unique_submission_id.sql` | timed out (2 fail) | Every `POST /api/leads` threw `ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint`; `test/helpers.js` kept an open keep-alive socket after failure |
| Bug 6b: revert `POST /api/leads` to send-before-insert (keeping `005`) | `exit=1` (1 fail) | `concurrent duplicate submission_id creates only one lead and sends only one thank-you email` |

TZ=UTC:                 exit=0 | tests 14 | pass 14 | fail 0
TZ=Asia/Kolkata:        exit=0 | tests 14 | pass 14 | fail 0
TZ=America/Los_Angeles: exit=0 | tests 14 | pass 14 | fail 0


Proposed commits (from 5f0bd3d, current timestamps):

chore(test): use test/*.test.js glob for Node 24 on Windows
fix(digest): use explicit IST bounds for yesterday's window
fix(stats): compute leads today from SQLite in IST
fix(leads): replace N+1 list lookups with a single JOIN query
fix(access): scope managers and :id routes to user leadScope
fix(migrations): backfill notes.content without editing migration 003
fix(leads): enforce unique submission_id and claim before mailing
docs(incidents): rewrite INCIDENTS.md concisely with limitations

---