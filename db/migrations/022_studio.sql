CREATE TABLE studio_documents (
 project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,
 document TEXT NOT NULL
);
