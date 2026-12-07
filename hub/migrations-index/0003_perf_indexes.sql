-- Covering index for shard-local subagent cost rollups in search filters, cost sorts, and facets.
CREATE INDEX IF NOT EXISTS sessions_parent_cost
  ON sessions (parent_session_id, session_id, cost_usd, is_sidechain);
