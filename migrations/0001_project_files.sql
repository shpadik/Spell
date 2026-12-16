-- Idempotent standalone migration. The Worker applies identical DDL lazily on
-- authenticated File API use, matching this app's existing auto-schema convention.
CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'plaintext',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS project_files_project_path ON project_files(project_id, path);
CREATE INDEX IF NOT EXISTS project_files_project_updated ON project_files(project_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS project_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  path TEXT NOT NULL,
  previous_content TEXT,
  new_content TEXT,
  applied_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_snapshots_message ON project_snapshots(message_id);
