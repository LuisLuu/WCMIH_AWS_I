ALTER TABLE document_memories
  ADD COLUMN IF NOT EXISTS document_id UUID,
  ADD COLUMN IF NOT EXISTS storage_mode VARCHAR(10),
  ADD COLUMN IF NOT EXISTS storage_key TEXT;

CREATE INDEX IF NOT EXISTS idx_document_memories_document_id
  ON document_memories(document_id);
