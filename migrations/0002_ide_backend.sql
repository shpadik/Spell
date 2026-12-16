-- Apply after 0001_project_files.sql; additive and repeatable.
CREATE TABLE IF NOT EXISTS ide_message_chunks (message_id TEXT NOT NULL, part INTEGER NOT NULL,
    content TEXT NOT NULL, PRIMARY KEY(message_id, part));
CREATE TABLE IF NOT EXISTS ide_message_projects (message_id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ide_patch_paths (project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, path TEXT NOT NULL, snapshot_id TEXT NOT NULL, state TEXT NOT NULL,
    applied_version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, message_id, path));
CREATE INDEX IF NOT EXISTS ide_patch_paths_message ON ide_patch_paths(message_id);
CREATE TABLE IF NOT EXISTS ide_file_versions (project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(project_id,path));
CREATE TABLE IF NOT EXISTS ide_operations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE);
CREATE TRIGGER IF NOT EXISTS ide_version_insert
    AFTER INSERT ON project_files WHEN EXISTS (SELECT 1 FROM router_projects WHERE id=NEW.project_id) BEGIN
      INSERT INTO ide_file_versions(project_id,path,version) VALUES (NEW.project_id,NEW.path,1)
      ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;
      
    END;
CREATE TRIGGER IF NOT EXISTS ide_version_update
    AFTER UPDATE ON project_files WHEN EXISTS (SELECT 1 FROM router_projects WHERE id=NEW.project_id) BEGIN
      INSERT INTO ide_file_versions(project_id,path,version) VALUES (NEW.project_id,NEW.path,1)
      ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;
      INSERT INTO ide_file_versions(project_id,path,version) SELECT OLD.project_id,OLD.path,1 WHERE OLD.path != NEW.path
        ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;
    END;
CREATE TRIGGER IF NOT EXISTS ide_version_delete
    AFTER DELETE ON project_files WHEN EXISTS (SELECT 1 FROM router_projects WHERE id=OLD.project_id) BEGIN
      INSERT INTO ide_file_versions(project_id,path,version) VALUES (OLD.project_id,OLD.path,1)
      ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;
      
    END;
