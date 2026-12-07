-- Performance indexes targeting the top production D1 bottlenecks observed in OTel spans:
--
-- 1. files_session_state: consumer.ts chooseBestParsed and supersede UPDATE filter by
--    (session_id = ? AND parse_state = 'parsed'). Without a composite index, SQLite picked
--    files_state(parse_state) and scanned all ~67k parsed rows on every ingest (~1,056s/week).
-- 2. idx_files_size: /machines computes SUM(size) over files (~711k rows). A covering index
--    avoids a 6s full-table scan while keeping idx_files_machine_state intact for watchdog.
-- 3. sessions_primary_recent: the default home page lists primary sessions ordered by
--    COALESCE(started_at, '') DESC, session_id DESC. This index serves page 1 in ~101 rows
--    instead of scanning and sorting all ~66k sessions.
-- 4. sessions_parent_cost: covering index for subagent child-tree cost rollups, avoiding
--    table lookups while walking parent_session_id edges.
-- 5. sessions_facet_cover: covering index for home-page facet aggregations so facet queries
--    never read wide title, first_interaction_title, cwd, or models columns.

CREATE INDEX IF NOT EXISTS files_session_state
  ON files (session_id, parse_state);

CREATE INDEX IF NOT EXISTS idx_files_size
  ON files (size);

CREATE INDEX IF NOT EXISTS sessions_primary_recent
  ON sessions (parent_session_id, is_sidechain, COALESCE(started_at, '') DESC, session_id DESC);

CREATE INDEX IF NOT EXISTS sessions_parent_cost
  ON sessions (parent_session_id, session_id, cost_usd, is_sidechain);

CREATE INDEX IF NOT EXISTS sessions_facet_cover
  ON sessions (
    parent_session_id,
    is_sidechain,
    harness,
    machine_id,
    os,
    primary_model,
    project_name,
    started_at,
    ended_at,
    repo_url,
    cost_usd
  );
