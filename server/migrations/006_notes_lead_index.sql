-- Justified by EXPLAIN QUERY PLAN:
--   GET /api/leads:     SCAN notes USING COVERING INDEX idx_notes_lead_id (avoids scanning note bodies for GROUP BY lead_id)
--   GET /api/leads/:id: SEARCH notes USING INDEX idx_notes_lead_id (lead_id=?) (avoids full scan of notes per detail view)
-- Speculative leads(created_at) and leads(team, owner_id) indexes from the removed 006_indexes.sql
-- are omitted (idx_leads_team_owner ignored owner_id and did not avoid sorting at the 400-row scale).
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
