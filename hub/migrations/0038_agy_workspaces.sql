-- Antigravity CLI transcripts never record their working directory. The machine-global
-- history.jsonl ({display, workspace, conversationId} per prompt) is the only source. The parse
-- consumer upserts this map whenever a history.jsonl is parsed and reads it when indexing a
-- transcript, so upload order does not matter and a mapping survives a truncated history.
CREATE TABLE agy_workspaces (
  machine_id TEXT NOT NULL,
  store TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  project_name TEXT,
  PRIMARY KEY (machine_id, store, conversation_id)
) STRICT, WITHOUT ROWID;
