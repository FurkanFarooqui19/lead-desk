-- Backfill notes.content for rows that existed before migration 003.
-- Migration 003 used `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`,
-- leaving content empty on every pre-existing note.
UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;
