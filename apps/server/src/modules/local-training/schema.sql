-- A03 training is project-local. No external grade book, publication, agent
-- execution, or mutation of a project asset is part of this receipt.
CREATE TABLE local_training_sessions (
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  lesson_id TEXT NOT NULL CHECK(lesson_id='a03'),
  lesson_version INTEGER NOT NULL CHECK(lesson_version=1),
  lesson_hash TEXT NOT NULL CHECK(length(lesson_hash)=64),
  lesson_json TEXT NOT NULL CHECK(json_valid(lesson_json) AND length(lesson_json)<=8192),
  PRIMARY KEY(project_id,session_id),
  UNIQUE(project_id,session_id,lesson_hash),
  CHECK(json_extract(lesson_json,'$.id') IS lesson_id AND json_extract(lesson_json,'$.version') IS lesson_version
    AND json_extract(lesson_json,'$.lessonHash') IS lesson_hash AND json_extract(lesson_json,'$.synthetic') IS 1)
) STRICT;
CREATE TRIGGER local_training_session_guard BEFORE INSERT ON local_training_sessions
WHEN NOT EXISTS (SELECT 1 FROM tasks WHERE id=NEW.session_id AND project_id=NEW.project_id
  AND type='training.a03.v1' AND state='draft' AND expected_version=0)
BEGIN SELECT RAISE(ABORT,'wrong training session'); END;

-- One creation followed by at most 64 submissions, including incorrect ones.
-- Never replace the student's first answer or store an answer key for a failure.
CREATE TABLE local_training_entries (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 65),
  step TEXT CHECK(step IN ('grain','june','july','edges')),
  answer_json TEXT CHECK(answer_json IS NULL OR (json_valid(answer_json) AND length(answer_json)<=256)),
  passed INTEGER CHECK(passed IN (0,1)),
  code TEXT CHECK(code IS NULL OR length(code) BETWEEN 1 AND 64),
  feedback TEXT CHECK(feedback IS NULL OR length(feedback) BETWEEN 1 AND 512),
  reference_json TEXT CHECK(reference_json IS NULL OR (json_valid(reference_json) AND length(reference_json)<=256)),
  previous_hash TEXT,
  receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64),
  event_cursor INTEGER NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY(project_id,request_id),
  UNIQUE(project_id,event_cursor),
  UNIQUE(project_id,session_id,revision),
  UNIQUE(project_id,session_id,receipt_hash),
  FOREIGN KEY(project_id,session_id) REFERENCES local_training_sessions(project_id,session_id),
  FOREIGN KEY(project_id,event_cursor) REFERENCES project_events(project_id,cursor),
  FOREIGN KEY(project_id,session_id,previous_hash)
    REFERENCES local_training_entries(project_id,session_id,receipt_hash),
  CHECK((revision=1)=(step IS NULL) AND (revision=1)=(answer_json IS NULL)
    AND (revision=1)=(passed IS NULL) AND (revision=1)=(previous_hash IS NULL)
    AND (revision=1)=(code IS NULL) AND (revision=1)=(feedback IS NULL)),
  CHECK((passed IS 1)=(reference_json IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX idx_training_passed_once ON local_training_entries(project_id,session_id,step) WHERE passed=1;
CREATE TRIGGER local_training_sequence BEFORE INSERT ON local_training_entries
WHEN NEW.revision>1 AND (
  NOT EXISTS (SELECT 1 FROM local_training_entries e
      WHERE e.project_id=NEW.project_id AND e.session_id=NEW.session_id
        AND e.revision=NEW.revision-1 AND e.receipt_hash=NEW.previous_hash)
  OR NEW.step IS NOT (SELECT CASE count(*) WHEN 0 THEN 'grain' WHEN 1 THEN 'june'
      WHEN 2 THEN 'july' WHEN 3 THEN 'edges' END FROM local_training_entries
      WHERE project_id=NEW.project_id AND session_id=NEW.session_id AND passed=1))
BEGIN SELECT RAISE(ABORT,'wrong training step'); END;

CREATE TABLE local_training_completions (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  lesson_hash TEXT NOT NULL,
  final_hash TEXT NOT NULL,
  evidence_hash TEXT NOT NULL CHECK(length(evidence_hash)=64),
  receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64),
  attempt_count INTEGER NOT NULL CHECK(attempt_count BETWEEN 4 AND 64),
  completed_at TEXT NOT NULL,
  PRIMARY KEY(project_id,session_id),
  FOREIGN KEY(project_id,session_id,lesson_hash) REFERENCES local_training_sessions(project_id,session_id,lesson_hash),
  FOREIGN KEY(project_id,session_id,final_hash) REFERENCES local_training_entries(project_id,session_id,receipt_hash)
) STRICT;
CREATE TRIGGER local_training_completed_guard BEFORE INSERT ON local_training_completions
WHEN NOT EXISTS (SELECT 1 FROM local_training_entries WHERE project_id=NEW.project_id AND session_id=NEW.session_id
  AND step='edges' AND passed=1 AND receipt_hash=NEW.final_hash AND revision=NEW.attempt_count+1)
BEGIN SELECT RAISE(ABORT,'incomplete training session'); END;
CREATE TRIGGER local_training_sessions_no_update BEFORE UPDATE ON local_training_sessions
BEGIN SELECT RAISE(ABORT,'immutable training session'); END;
CREATE TRIGGER local_training_sessions_no_delete BEFORE DELETE ON local_training_sessions
BEGIN SELECT RAISE(ABORT,'immutable training session'); END;
CREATE TRIGGER local_training_entries_no_update BEFORE UPDATE ON local_training_entries
BEGIN SELECT RAISE(ABORT,'immutable training attempts'); END;
CREATE TRIGGER local_training_entries_no_delete BEFORE DELETE ON local_training_entries
BEGIN SELECT RAISE(ABORT,'immutable training attempts'); END;
CREATE TRIGGER local_training_receipts_no_update BEFORE UPDATE ON local_training_completions
BEGIN SELECT RAISE(ABORT,'immutable training receipt'); END;
CREATE TRIGGER local_training_receipts_no_delete BEFORE DELETE ON local_training_completions
BEGIN SELECT RAISE(ABORT,'immutable training receipt'); END;
