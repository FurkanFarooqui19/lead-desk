-- Enforce uniqueness of non-null submission_id values so double-submits cannot
-- create duplicate leads across concurrent requests or multiple instances.
-- Clear submission_id on duplicate rows rather than deleting them so existing
-- data and referencing notes stay intact.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
