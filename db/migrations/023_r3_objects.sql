-- R3: immutable per-object revisions, pinned edges and replay ledger. Legacy document remains untouched.
CREATE TABLE r3_objects (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('note','material','analysis','run','view','dashboard','canvas','report')),
 title TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=1), updated_at TEXT NOT NULL,
 PRIMARY KEY(project_id,id)
) STRICT;
CREATE INDEX r3_list ON r3_objects(project_id,kind,updated_at DESC,id);
CREATE TABLE r3_versions (
 project_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),
 title TEXT NOT NULL,created_at TEXT NOT NULL, PRIMARY KEY(project_id,id,revision),
 FOREIGN KEY(project_id,id) REFERENCES r3_objects(project_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE r3_edges (
 project_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,seq INTEGER NOT NULL,
 target_id TEXT, target_rev INTEGER, asset_id TEXT, version_id TEXT, field_id TEXT,part_id TEXT,source_row INTEGER,relation TEXT NOT NULL,
 PRIMARY KEY(project_id,id,revision,seq),
 FOREIGN KEY(project_id,id,revision) REFERENCES r3_versions(project_id,id,revision) ON DELETE CASCADE,
 FOREIGN KEY(project_id,target_id,target_rev) REFERENCES r3_versions(project_id,id,revision),
 CHECK((target_id IS NOT NULL AND target_rev IS NOT NULL AND asset_id IS NULL AND version_id IS NULL) OR
       (target_id IS NULL AND target_rev IS NULL AND asset_id IS NOT NULL AND version_id IS NOT NULL))
) STRICT;
CREATE INDEX r3_incoming ON r3_edges(project_id,target_id,target_rev);
CREATE INDEX r3_assetuses ON r3_edges(project_id,asset_id,version_id);
CREATE TABLE r3_operations(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, operation_id TEXT NOT NULL,
 digest TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(project_id,operation_id),
 FOREIGN KEY(project_id,id,revision) REFERENCES r3_versions(project_id,id,revision) ON DELETE CASCADE) STRICT;
CREATE TABLE r3_legacy_imports(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,operation_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(project_id,operation_id)) STRICT;
-- V22 notes retain exact original identities & raw view hints. Column positions are not treated as stable field IDs.
INSERT INTO r3_objects
SELECT s.project_id,n.value->>'$.id','note',n.value->>'$.title',1,strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM studio_documents s,json_each(s.document,'$.notes') n;
INSERT INTO r3_versions
SELECT s.project_id,o.id,1,json_object('text',n.value->>'$.body','source',n.value->>'$.source','legacy',json(n.value),'binding',
 CASE WHEN json_type(n.value,'$.view')='object' THEN 'unverified-legacy-view' ELSE 'none' END),o.title,o.updated_at
FROM studio_documents s,json_each(s.document,'$.notes') n JOIN r3_objects o ON o.project_id=s.project_id AND o.id=n.value->>'$.id';
INSERT INTO r3_edges(project_id,id,revision,seq,target_id,target_rev,relation)
SELECT s.project_id,n.value->>'$.id',1,CAST(l.key AS INTEGER),t.id,1,'related'
FROM studio_documents s,json_each(s.document,'$.notes') n,json_each(n.value,'$.links') l
JOIN r3_objects t ON t.project_id=s.project_id AND t.id=l.value;
-- Recover legacy column positions only when the recorded exact input version has mapped ordinal evidence.
WITH verified AS (
 SELECT v.project_id,v.id,av.asset_id,av.id vid,
 (SELECT f.stable_key FROM field_mappings m JOIN asset_fields f ON f.id=m.field_id AND f.project_id=m.project_id
  WHERE m.project_id=v.project_id AND m.asset_version_id=av.id AND m.source_ordinal=json_extract(v.body,'$.legacy.view.group')) g,
 (SELECT f.stable_key FROM field_mappings m JOIN asset_fields f ON f.id=m.field_id AND f.project_id=m.project_id
  WHERE m.project_id=v.project_id AND m.asset_version_id=av.id AND m.source_ordinal=json_extract(v.body,'$.legacy.view.field')) f,
 (SELECT f.stable_key FROM field_mappings m JOIN asset_fields f ON f.id=m.field_id AND f.project_id=m.project_id
  WHERE m.project_id=v.project_id AND m.asset_version_id=av.id AND m.source_ordinal=json_extract(v.body,'$.legacy.view.filter')) filter_key,
 json_extract(v.body,'$.legacy.view.filter') filter_n
 FROM r3_versions v JOIN asset_versions av ON av.id=json_extract(v.body,'$.legacy.view.version') AND av.asset_id=json_extract(v.body,'$.legacy.view.asset')
 AND av.project_id=v.project_id AND av.status IN('sealed','archived')
 WHERE json_type(v.body,'$.legacy.view.group')='integer' AND json_type(v.body,'$.legacy.view.field')='integer'
)
UPDATE r3_versions SET body=json_set(body,'$.binding','verified-version','$.assetId',k.asset_id,'$.versionId',k.vid,'$.groupFieldId',k.g,'$.valueFieldId',k.f,'$.filterFieldId',k.filter_key)
FROM verified k WHERE k.project_id=r3_versions.project_id AND k.id=r3_versions.id AND k.g IS NOT NULL AND k.f IS NOT NULL AND (k.filter_n IS NULL OR k.filter_n<0 OR k.filter_key IS NOT NULL);
INSERT INTO r3_edges(project_id,id,revision,seq,asset_id,version_id,relation)
SELECT project_id,id,1,2097151,body->>'$.assetId',body->>'$.versionId','derived-from' FROM r3_versions WHERE body->>'$.binding'='verified-version';
-- One canvas contains V22 boxes in their original order/coords; unresolved note links remain visible as raw legacy evidence.
INSERT INTO r3_objects SELECT project_id,'r3:legacy-board','canvas','旧版项目画布',1,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM studio_documents WHERE json_array_length(document,'$.boxes')>0;
INSERT INTO r3_versions SELECT s.project_id,o.id,1,json_object('boxes',json_extract(s.document,'$.boxes'),'format','legacy-v22'),o.title,o.updated_at
FROM studio_documents s JOIN r3_objects o ON o.project_id=s.project_id AND o.id='r3:legacy-board';
INSERT INTO r3_edges(project_id,id,revision,seq,target_id,target_rev,relation)
SELECT s.project_id,'r3:legacy-board',1,CAST(b.key AS INTEGER),o.id,1,'contains-note'
FROM studio_documents s,json_each(s.document,'$.boxes') b JOIN r3_objects o ON o.project_id=s.project_id AND o.id=b.value->>'$.noteId';
