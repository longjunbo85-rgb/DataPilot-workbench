import type { DatabaseSync } from 'node:sqlite';
import type {
  AssetField,
  AssetSummary,
  AssetVersionSummary,
  Coverage,
  FieldLogicalType,
  FieldProfile,
  FieldTypeEvidence,
  PhysicalPartSummary,
  FieldMappingSummary,
  IngestBatchStatus,
  IngestFileSummary,
  IngestGroup,
  StoredFormat
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';

interface DataSourceRow {
  id: string;
  project_id: string;
  name: string;
  kind: string;
  scope: string;
  status: 'enabled' | 'disabled';
  created_at: string;
  updated_at: string;
  asset_count?: number;
}

interface AssetRow {
  id: string;
  project_id: string;
  source_id: string;
  name: string;
  description: string | null;
  revision: number;
  active_version_id: string | null;
  created_at: string;
  updated_at: string;
  source_name?: string;
  version_count?: number;
  field_count?: number;
  coverage?: string | null;
}

interface VersionRow {
  id: string;
  asset_id: string;
  project_id: string;
  version_number: number;
  parent_id: string | null;
  schema_hash: string;
  content_hash: string;
  coverage: string;
  profile: string;
  status: 'draft' | 'sealed' | 'archived';
  source_batch_id: string | null;
  note: string | null;
  created_at: string;
  sealed_at: string | null;
}

interface PartRow {
  id: string;
  ordinal: number;
  partition_key: string | null;
  source_name: string;
  source_path: string | null;
  source_ref: string;
  sha256: string;
  size_bytes: number;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  sheet_name: string | null;
  row_count: number;
  accepted_rows: number;
  rejected_rows: number;
  status: 'accepted' | 'quarantined' | 'missing';
}

interface FieldRow {
  id: string;
  asset_id: string;
  stable_key: string;
  name: string;
  ordinal: number;
  logical_type: FieldLogicalType;
  confirmed_type: string | null;
  nullable: number;
  type_profile: string;
}

interface MappingRow {
  field_id: string;
  source_column: string;
  source_ordinal: number;
  stable_key: string;
}

interface BatchRow {
  id: string;
  project_id: string;
  source_id: string;
  status: IngestBatchStatus;
  request: string;
  summary: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface FileRow {
  id: string;
  batch_id: string;
  project_id: string;
  name: string;
  relative_path: string;
  size_bytes: number;
  sha256: string;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  sheet_name: string | null;
  header: string;
  row_count: number;
  duplicate_of: string | null;
  content_conflict: number;
  status: 'staged' | 'parsed' | 'duplicate' | 'rejected' | 'imported';
  error_message: string | null;
  meta: string;
  created_at: string;
}

interface GroupRow {
  id: string;
  batch_id: string;
  table_name: string;
  mode: 'row_parts' | 'field_split';
  completeness: 'complete' | 'incomplete' | 'unknown';
  declared_parts: number | null;
  confidence: 'high' | 'medium' | 'low';
  plan: string;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapVersion(row: VersionRow): AssetVersionSummary {
  return {
    id: row.id,
    assetId: row.asset_id,
    versionNumber: row.version_number,
    parentId: row.parent_id,
    status: row.status,
    schemaHash: row.schema_hash,
    contentHash: row.content_hash,
    coverage: parseJson<Coverage>(row.coverage, {
      declaredParts: null,
      acceptedParts: 0,
      missingParts: 0,
      scannedRows: 0,
      rejectedRows: 0,
      unreadRanges: []
    }),
    createdAt: row.created_at,
    sealedAt: row.sealed_at,
    note: row.note,
    sourceBatchId: row.source_batch_id
  };
}

function mapPart(row: PartRow): PhysicalPartSummary {
  return {
    id: row.id,
    ordinal: row.ordinal,
    partitionKey: row.partition_key,
    sourceName: row.source_name,
    sourcePath: row.source_path,
    sourceRef: row.source_ref,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    format: row.format,
    encoding: row.encoding,
    delimiter: row.delimiter,
    sheetName: row.sheet_name,
    rowCount: row.row_count,
    acceptedRows: row.accepted_rows,
    rejectedRows: row.rejected_rows,
    status: row.status
  };
}

function mapField(row: FieldRow): AssetField {
  const profile = parseJson<Record<string, unknown>>(row.type_profile, {});
  return {
    id: row.id,
    assetId: row.asset_id,
    stableKey: row.stable_key,
    name: row.name,
    ordinal: row.ordinal,
    logicalType: row.logical_type,
    confirmedType: (row.confirmed_type as FieldLogicalType | null) ?? null,
    nullable: row.nullable === 1,
    evidence: (profile['evidence'] as FieldTypeEvidence | undefined) ?? null
  };
}

function mapSummary(row: AssetRow): AssetSummary {
  const coverage = row.coverage ? parseJson<Coverage>(row.coverage, null as unknown as Coverage) : null;
  return {
    id: row.id,
    projectId: row.project_id,
    sourceId: row.source_id,
    sourceName: row.source_name ?? '',
    name: row.name,
    description: row.description,
    activeVersionId: row.active_version_id,
    versionCount: row.version_count ?? 0,
    fieldCount: row.field_count ?? 0,
    recordCount: coverage?.scannedRows ?? 0,
    rejectedCount: coverage?.rejectedRows ?? 0,
    completeness: coverage
      ? coverage.declaredParts === null
        ? 'unknown'
        : coverage.missingParts > 0
          ? 'incomplete'
          : 'complete'
      : 'unknown',
    updatedAt: row.updated_at,
    createdAt: row.created_at
  };
}

export interface CreateBatchInput {
  id: string;
  projectId: string;
  sourceId: string;
  status: IngestBatchStatus;
  request?: Record<string, unknown>;
}

export interface CreateFileInput {
  id: string;
  batchId: string;
  projectId: string;
  name: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  sheetName: string | null;
  header: string[];
  rowCount: number;
  duplicateOf: string | null;
  contentConflict: boolean;
  status: 'staged' | 'parsed' | 'duplicate' | 'rejected' | 'imported';
  meta: Record<string, unknown>;
}

export interface InsertVersionInput {
  id: string;
  assetId: string;
  projectId: string;
  versionNumber: number;
  parentId: string | null;
  schemaHash: string;
  contentHash: string;
  coverage: Coverage;
  profile: Record<string, FieldProfile>;
  profileCoverage: { fullScan: boolean; scannedRows: number; rejectedRows: number; rejectsTruncated?: boolean };
  sourceBatchId: string | null;
  note: string | null;
}

export interface InsertPartInput {
  id: string;
  assetVersionId: string;
  projectId: string;
  ordinal: number;
  partitionKey: string | null;
  sourceName: string;
  sourcePath: string | null;
  sourceRef: string;
  sha256: string;
  sizeBytes: number;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  sheetName: string | null;
  rowCount: number;
  acceptedRows: number;
  rejectedRows: number;
}

export interface InsertFieldInput {
  id: string;
  assetId: string;
  projectId: string;
  stableKey: string;
  name: string;
  ordinal: number;
  logicalType: FieldLogicalType;
  nullable: boolean;
  typeProfile: Record<string, unknown>;
}

export class AssetRepository {
  constructor(private readonly db: DatabaseSync) {}

  /* ------------------------------ 数据源 ------------------------------ */

  insertDataSource(input: {
    id: string;
    projectId: string;
    name: string;
    kind: string;
    scope: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO data_sources (id, project_id, name, kind, scope, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'enabled', ?, ?)`
      )
      .run(input.id, input.projectId, input.name, input.kind, input.scope, now, now);
  }

  listPortableSourceCandidates(projectId:string) {
    return this.db.prepare('SELECT id,name,kind,status FROM data_sources WHERE project_id=? ORDER BY id LIMIT 501')
      .all(projectId) as unknown as Array<{id:string;name:string;kind:string;status:'enabled'|'disabled'}>;
  }

  listDataSources(projectId: string): DataSourceRow[] {
    return this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM assets a WHERE a.source_id = s.id) AS asset_count
         FROM data_sources s
         WHERE s.project_id = ?
         ORDER BY s.created_at ASC`
      )
      .all(projectId) as unknown as DataSourceRow[];
  }

  findDataSource(projectId: string, sourceId: string): DataSourceRow | null {
    const row = this.db
      .prepare('SELECT * FROM data_sources WHERE project_id = ? AND id = ?')
      .get(projectId, sourceId) as DataSourceRow | undefined;
    return row ?? null;
  }

  findDataSourceByName(projectId: string, name: string): DataSourceRow | null {
    const row = this.db
      .prepare('SELECT * FROM data_sources WHERE project_id = ? AND name = ?')
      .get(projectId, name) as DataSourceRow | undefined;
    return row ?? null;
  }

  updateDataSource(projectId: string, sourceId: string, input: { name?: string; status?: string }): void {
    const current = this.findDataSource(projectId, sourceId);
    if (!current) {
      throw new AppError(404, 'DATASOURCE_NOT_FOUND', '数据源不存在');
    }
    this.db
      .prepare('UPDATE data_sources SET name = ?, status = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(input.name ?? current.name, input.status ?? current.status, new Date().toISOString(), sourceId, projectId);
  }

  /* ------------------------------- 资产 ------------------------------- */

  insertAsset(input: {
    id: string;
    projectId: string;
    sourceId: string;
    name: string;
    description: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO assets (id, project_id, source_id, name, description, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(input.id, input.projectId, input.sourceId, input.name, input.description, now, now);
  }

  findAsset(projectId: string, assetId: string): AssetRow | null {
    const row = this.db
      .prepare(
        `SELECT a.*, s.name AS source_name,
                (SELECT COUNT(*) FROM asset_versions v WHERE v.asset_id = a.id) AS version_count,
                (SELECT COUNT(*) FROM asset_fields f WHERE f.asset_id = a.id) AS field_count,
                (SELECT coverage FROM asset_versions v WHERE v.id = a.active_version_id) AS coverage
         FROM assets a JOIN data_sources s ON s.id = a.source_id
         WHERE a.project_id = ? AND a.id = ?`
      )
      .get(projectId, assetId) as AssetRow | undefined;
    return row ?? null;
  }

  findAssetByName(projectId: string, name: string): AssetRow | null {
    const row = this.db
      .prepare('SELECT * FROM assets WHERE project_id = ? AND name = ?')
      .get(projectId, name) as AssetRow | undefined;
    return row ?? null;
  }

  listAssets(
    projectId: string,
    query: { sourceId?: string; q?: string; limit: number; offset: number }
  ): { items: AssetSummary[]; total: number } {
    const conditions = ['a.project_id = ?'];
    const params: Array<string | number> = [projectId];
    if (query.sourceId) {
      conditions.push('a.source_id = ?');
      params.push(query.sourceId);
    }
    if (query.q && query.q.trim().length > 0) {
      conditions.push('(a.name LIKE ? OR a.description LIKE ?)');
      const like = `%${query.q.trim()}%`;
      params.push(like, like);
    }
    const where = conditions.join(' AND ');
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM assets a WHERE ${where}`)
      .get(...params) as { total: number };
    const rows = this.db
      .prepare(
        `SELECT a.*, s.name AS source_name,
                (SELECT COUNT(*) FROM asset_versions v WHERE v.asset_id = a.id) AS version_count,
                (SELECT COUNT(*) FROM asset_fields f WHERE f.asset_id = a.id) AS field_count,
                (SELECT coverage FROM asset_versions v WHERE v.id = a.active_version_id) AS coverage
         FROM assets a JOIN data_sources s ON s.id = a.source_id
         WHERE ${where}
         ORDER BY a.updated_at DESC, a.id ASC
         LIMIT ? OFFSET ?`
      )
      .all(...params, query.limit, query.offset) as unknown as AssetRow[];
    return { items: rows.map(mapSummary), total: totalRow.total };
  }

  assetRevision(projectId: string, assetId: string): number {
    const row = this.db
      .prepare('SELECT revision FROM assets WHERE project_id = ? AND id = ?')
      .get(projectId, assetId) as { revision: number } | undefined;
    if (!row) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在');
    }
    return row.revision;
  }

  updateAsset(
    projectId: string,
    assetId: string,
    input: { name?: string; description?: string | null; expectedRevision: number }
  ): void {
    const current = this.db
      .prepare('SELECT revision FROM assets WHERE project_id = ? AND id = ?')
      .get(projectId, assetId) as { revision: number } | undefined;
    if (!current) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在');
    }
    if (current.revision !== input.expectedRevision) {
      throw new AppError(409, 'REVISION_CONFLICT', `资产已被其他窗口修改（当前版本 ${current.revision}）`, {
        details: [
          { path: 'expectedRevision', message: `当前版本 ${current.revision}，请刷新后重试` }
        ]
      });
    }
    const row = this.db
      .prepare('SELECT name, description FROM assets WHERE project_id = ? AND id = ?')
      .get(projectId, assetId) as { name: string; description: string | null };
    if (input.name !== undefined) {
      const conflict = this.findAssetByName(projectId, input.name);
      if (conflict && conflict.id !== assetId) {
        throw new AppError(409, 'ASSET_NAME_CONFLICT', '同一项目内已存在同名数据资产', {
          details: [{ path: 'name', message: input.name }]
        });
      }
    }
    this.db
      .prepare(
        `UPDATE assets SET name = ?, description = ?, revision = revision + 1, updated_at = ?
         WHERE project_id = ? AND id = ?`
      )
      .run(
        input.name ?? row.name,
        input.description !== undefined ? input.description : row.description,
        new Date().toISOString(),
        projectId,
        assetId
      );
  }

  setActiveVersion(projectId: string, assetId: string, versionId: string): void {
    this.db
      .prepare('UPDATE assets SET active_version_id = ?, updated_at = ? WHERE project_id = ? AND id = ?')
      .run(versionId, new Date().toISOString(), projectId, assetId);
  }

  /* ------------------------------- 字段 ------------------------------- */

  insertFields(fields: InsertFieldInput[]): void {
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `INSERT INTO asset_fields (id, asset_id, project_id, stable_key, name, ordinal, logical_type, confirmed_type, nullable, type_profile, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
    );
    for (const field of fields) {
      statement.run(
        field.id,
        field.assetId,
        field.projectId,
        field.stableKey,
        field.name,
        field.ordinal,
        field.logicalType,
        field.nullable ? 1 : 0,
        JSON.stringify(field.typeProfile),
        now
      );
    }
  }

  listFields(assetId: string): AssetField[] {
    const rows = this.db
      .prepare('SELECT * FROM asset_fields WHERE asset_id = ? ORDER BY ordinal ASC')
      .all(assetId) as unknown as FieldRow[];
    return rows.map(mapField);
  }

  updateFieldType(assetId: string, stableKey: string, type: FieldLogicalType): void {
    const result = this.db
      .prepare('UPDATE asset_fields SET logical_type = ?, confirmed_type = ? WHERE asset_id = ? AND stable_key = ?')
      .run(type, type, assetId, stableKey);
    if (result.changes === 0) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '字段不存在');
    }
  }

  /* ------------------------------- 版本 ------------------------------- */

  nextVersionNumber(assetId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM asset_versions WHERE asset_id = ?')
      .get(assetId) as { next: number };
    return row.next;
  }

  insertVersion(input: InsertVersionInput): void {
    this.db
      .prepare(
        `INSERT INTO asset_versions
         (id, asset_id, project_id, version_number, parent_id, schema_hash, content_hash, coverage, profile, status, source_batch_id, note, created_at, sealed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sealed', ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.assetId,
        input.projectId,
        input.versionNumber,
        input.parentId,
        input.schemaHash,
        input.contentHash,
        JSON.stringify(input.coverage),
        JSON.stringify({ fields: input.profile, coverage: input.profileCoverage }),
        input.sourceBatchId,
        input.note,
        new Date().toISOString(),
        new Date().toISOString()
      );
  }

  listVersions(assetId: string): AssetVersionSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY version_number DESC')
      .all(assetId) as unknown as VersionRow[];
    return rows.map(mapVersion);
  }

  /** 备份用：读取项目内每个资产的活动版本、字段与分片。 */
  listBackupAssets(projectId: string): Array<{
    assetId: string;
    name: string;
    description: string | null;
    sourceName: string;
    fields: Array<{ stableKey: string; name: string; logicalType: FieldLogicalType; ordinal: number }>;
    parts: PhysicalPartSummary[];
    recordCount: number;
    rejectedCount: number;
  }> {
    const assets = this.db
      .prepare(
        `SELECT a.id, a.name, a.description, a.active_version_id, s.name AS source_name,
                v.coverage AS coverage
         FROM assets a
         JOIN data_sources s ON s.id = a.source_id
         LEFT JOIN asset_versions v ON v.id = a.active_version_id
         WHERE a.project_id = ?
         ORDER BY a.created_at ASC`
      )
      .all(projectId) as unknown as Array<{
      id: string;
      name: string;
      description: string | null;
      active_version_id: string | null;
      source_name: string;
      coverage: string | null;
    }>;
    return assets
      .filter((asset) => asset.active_version_id !== null)
      .map((asset) => {
        const coverage = asset.coverage
          ? parseJson<Coverage>(asset.coverage, {
              declaredParts: null,
              acceptedParts: 0,
              missingParts: 0,
              scannedRows: 0,
              rejectedRows: 0,
              unreadRanges: []
            })
          : null;
        return {
          assetId: asset.id,
          name: asset.name,
          description: asset.description,
          sourceName: asset.source_name,
          fields: this.listFields(asset.id).map((field) => ({
            stableKey: field.stableKey,
            name: field.name,
            logicalType: field.logicalType,
            ordinal: field.ordinal
          })),
          parts: this.listParts(asset.active_version_id as string),
          recordCount: coverage?.scannedRows ?? 0,
          rejectedCount: coverage?.rejectedRows ?? 0
        };
      });
  }

  renameAssetDirect(projectId: string, assetId: string, name: string, description: string | null): void {
    this.db
      .prepare('UPDATE assets SET name = ?, description = ?, updated_at = ? WHERE project_id = ? AND id = ?')
      .run(name, description, new Date().toISOString(), projectId, assetId);
  }

  findVersion(projectId: string, versionId: string): (AssetVersionSummary & { assetId: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM asset_versions WHERE project_id = ? AND id = ?')
      .get(projectId, versionId) as VersionRow | undefined;
    if (!row) {
      return null;
    }
    return { ...mapVersion(row), assetId: row.asset_id };
  }

  findAssetVersion(assetId: string, versionId: string): AssetVersionSummary | null {
    const row = this.db
      .prepare('SELECT * FROM asset_versions WHERE asset_id = ? AND id = ?')
      .get(assetId, versionId) as VersionRow | undefined;
    return row ? mapVersion(row) : null;
  }

  versionProfile(versionId: string): {
    fields: Record<string, FieldProfile>;
    coverage: { fullScan: boolean; scannedRows: number; rejectedRows: number; rejectsTruncated?: boolean };
  } {
    const row = this.db
      .prepare('SELECT profile FROM asset_versions WHERE id = ?')
      .get(versionId) as { profile: string } | undefined;
    if (!row) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const parsed = parseJson<{
      fields?: Record<string, FieldProfile>;
      coverage?: { fullScan: boolean; scannedRows: number; rejectedRows: number };
    }>(row.profile, {});
    return {
      fields: parsed.fields ?? {},
      coverage: parsed.coverage ?? { fullScan: true, scannedRows: 0, rejectedRows: 0 }
    };
  }

  /* ------------------------------ 物理分片 ------------------------------ */

  insertParts(parts: InsertPartInput[]): void {
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `INSERT INTO physical_parts
       (id, asset_version_id, project_id, ordinal, partition_key, source_name, source_path, source_ref, sha256, size_bytes,
        format, encoding, delimiter, sheet_name, row_count, accepted_rows, rejected_rows, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?)`
    );
    for (const part of parts) {
      statement.run(
        part.id,
        part.assetVersionId,
        part.projectId,
        part.ordinal,
        part.partitionKey,
        part.sourceName,
        part.sourcePath,
        part.sourceRef,
        part.sha256,
        part.sizeBytes,
        part.format,
        part.encoding,
        part.delimiter,
        part.sheetName,
        part.rowCount,
        part.acceptedRows,
        part.rejectedRows,
        now
      );
    }
  }

  listParts(versionId: string): PhysicalPartSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM physical_parts WHERE asset_version_id = ? ORDER BY ordinal ASC')
      .all(versionId) as unknown as PartRow[];
    return rows.map(mapPart);
  }

  /* ------------------------------ 字段映射 ------------------------------ */

  insertMappings(
    versionId: string,
    projectId: string,
    mappings: Array<{ id: string; fieldId: string; sourceColumn: string; sourceOrdinal: number; typeProfile: Record<string, unknown> }>
  ): void {
    const statement = this.db.prepare(
      `INSERT INTO field_mappings (id, asset_version_id, project_id, field_id, source_column, source_ordinal, type_profile)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const mapping of mappings) {
      statement.run(
        mapping.id,
        versionId,
        projectId,
        mapping.fieldId,
        mapping.sourceColumn,
        mapping.sourceOrdinal,
        JSON.stringify(mapping.typeProfile)
      );
    }
  }

  /** 备份按字段稳定序号读取封存时类型。旧库没有 sealedType，必须由 schemaHash 校验后再使用。 */
  listImportTypes(projectId: string, assetId: string, versionId: string) {
    return this.db.prepare(`
      SELECT f.stable_key AS key, json_extract(m.type_profile, '$.sealedType') AS sealed,
             json_extract(m.type_profile, '$.inferredType') AS inferred
        FROM field_mappings m JOIN asset_fields f ON f.id=m.field_id AND f.project_id=m.project_id
       WHERE m.project_id=? AND f.asset_id=? AND m.asset_version_id=? ORDER BY f.ordinal
    `).all(projectId, assetId, versionId) as unknown as Array<{
      key: string; sealed: FieldLogicalType | null; inferred: FieldLogicalType | null;
    }>;
  }

  listMappings(versionId: string): FieldMappingSummary[] {
    const rows = this.db
      .prepare(
        `SELECT m.field_id, m.source_column, m.source_ordinal, f.stable_key
         FROM field_mappings m JOIN asset_fields f ON f.id = m.field_id
         WHERE m.asset_version_id = ?
         ORDER BY m.source_ordinal ASC`
      )
      .all(versionId) as unknown as MappingRow[];
    return rows.map((row) => ({
      fieldId: row.field_id,
      stableKey: row.stable_key,
      sourceColumn: row.source_column,
      sourceOrdinal: row.source_ordinal
    }));
  }

  /* ------------------------------ 导入批次 ------------------------------ */

  insertBatch(input: CreateBatchInput): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ingest_batches (id, project_id, source_id, status, request, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`
      )
      .run(input.id, input.projectId, input.sourceId, input.status, JSON.stringify(input.request ?? {}), now, now);
  }

  findBatch(projectId: string, batchId: string): BatchRow | null {
    const row = this.db
      .prepare('SELECT * FROM ingest_batches WHERE project_id = ? AND id = ?')
      .get(projectId, batchId) as BatchRow | undefined;
    return row ?? null;
  }

  updateBatch(
    batchId: string,
    input: {
      status?: IngestBatchStatus;
      request?: Record<string, unknown>;
      summary?: Record<string, unknown>;
      errorMessage?: string | null;
      finished?: boolean;
    }
  ): void {
    const current = this.db
      .prepare('SELECT status, request, summary, error_message, finished_at FROM ingest_batches WHERE id = ?')
      .get(batchId) as
      | { status: string; request: string; summary: string; error_message: string | null; finished_at: string | null }
      | undefined;
    if (!current) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE ingest_batches SET status = ?, request = ?, summary = ?, error_message = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        input.status ?? current.status,
        input.request ? JSON.stringify(input.request) : current.request,
        input.summary ? JSON.stringify(input.summary) : current.summary,
        input.errorMessage !== undefined ? input.errorMessage : current.error_message,
        now,
        input.finished ? now : current.finished_at,
        batchId
      );
  }

  insertFile(input: CreateFileInput): void {
    this.db
      .prepare(
        `INSERT INTO ingest_files
         (id, batch_id, project_id, name, relative_path, size_bytes, sha256, format, encoding, delimiter, sheet_name,
          header, row_count, duplicate_of, content_conflict, status, error_message, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      )
      .run(
        input.id,
        input.batchId,
        input.projectId,
        input.name,
        input.relativePath,
        input.sizeBytes,
        input.sha256,
        input.format,
        input.encoding,
        input.delimiter,
        input.sheetName,
        JSON.stringify(input.header),
        input.rowCount,
        input.duplicateOf,
        input.contentConflict ? 1 : 0,
        input.status,
        JSON.stringify(input.meta),
        new Date().toISOString()
      );
  }

  listFiles(batchId: string): FileRow[] {
    return this.db
      .prepare('SELECT * FROM ingest_files WHERE batch_id = ? ORDER BY created_at ASC, name ASC')
      .all(batchId) as unknown as FileRow[];
  }

  deleteFiles(batchId: string): void {
    this.db.prepare('DELETE FROM ingest_files WHERE batch_id = ?').run(batchId);
  }

  markFilesImported(batchId: string): void {
    this.db
      .prepare("UPDATE ingest_files SET status = 'imported' WHERE batch_id = ? AND status IN ('parsed','duplicate')")
      .run(batchId);
  }

  replaceGroups(batchId: string, projectId: string, groups: IngestGroup[]): void {
    this.db.prepare('DELETE FROM ingest_groups WHERE batch_id = ?').run(batchId);
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `INSERT INTO ingest_groups
       (id, batch_id, project_id, table_name, mode, completeness, declared_parts, confidence, plan, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const group of groups) {
      statement.run(
        group.id,
        batchId,
        projectId,
        group.tableName,
        group.mode,
        group.completeness,
        group.declaredParts,
        group.confidence,
        JSON.stringify(group),
        now
      );
    }
  }

  listGroups(batchId: string): IngestGroup[] {
    const rows = this.db
      .prepare('SELECT * FROM ingest_groups WHERE batch_id = ? ORDER BY table_name ASC')
      .all(batchId) as unknown as GroupRow[];
    return rows.map((row) => parseJson<IngestGroup>(row.plan, {
      id: row.id,
      tableName: row.table_name,
      fileIds: [],
      mode: row.mode,
      confidence: row.confidence,
      completeness: row.completeness,
      declaredParts: row.declared_parts,
      missingParts: [],
      header: [],
      fields: [],
      issues: [],
      duplicateFileIds: [],
      conflictFileIds: [],
      targetAssetId: null,
      supported: true
    }));
  }

  /* ------------------------------ 内容对象 ------------------------------ */

  findObject(projectId: string, sha256: string): { relativePath: string; sizeBytes: number } | null {
    const row = this.db
      .prepare('SELECT relative_path, size_bytes FROM project_objects WHERE project_id = ? AND sha256 = ?')
      .get(projectId, sha256) as { relative_path: string; size_bytes: number } | undefined;
    return row ? { relativePath: row.relative_path, sizeBytes: row.size_bytes } : null;
  }

  upsertObject(projectId: string, sha256: string, relativePath: string, sizeBytes: number): void {
    this.db
      .prepare(
        `INSERT INTO project_objects (project_id, sha256, relative_path, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, sha256) DO NOTHING`
      )
      .run(projectId, sha256, relativePath, sizeBytes, new Date().toISOString());
  }

  /* ------------------------------ 解析拒绝 ------------------------------ */

  insertRejects(
    projectId: string,
    versionId: string,
    rows: Array<{ id: string; partId: string; sourceRow: number; reason: string; detail: string; rawLine: string }>
  ): void {
    const statement = this.db.prepare(
      `INSERT INTO parse_rejects (id, project_id, asset_version_id, part_id, source_row, reason, detail, raw_line, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const row of rows) {
      statement.run(row.id, projectId, versionId, row.partId, row.sourceRow, row.reason, row.detail, row.rawLine, now);
    }
  }

  listRejects(versionId: string, offset: number, limit: number): { rows: Array<{
    id: string;
    part_id: string;
    source_row: number;
    reason: string;
    detail: string;
    raw_line: string;
    ordinal: number;
  }>; total: number } {
    const total = this.db
      .prepare('SELECT COUNT(*) AS total FROM parse_rejects WHERE asset_version_id = ?')
      .get(versionId) as { total: number };
    const rows = this.db
      .prepare(
        `SELECT r.id, r.part_id, r.source_row, r.reason, r.detail, r.raw_line, p.ordinal
         FROM parse_rejects r LEFT JOIN physical_parts p ON p.id = r.part_id
         WHERE r.asset_version_id = ?
         ORDER BY r.source_row ASC
         LIMIT ? OFFSET ?`
      )
      .all(versionId, limit, offset) as unknown as Array<{
      id: string;
      part_id: string;
      source_row: number;
      reason: string;
      detail: string;
      raw_line: string;
      ordinal: number;
    }>;
    return { rows, total: total.total };
  }
}

export function mapFileRow(row: FileRow): IngestFileSummary {
  const meta = parseJson<{ sheets?: IngestFileSummary['sheets'] }>(row.meta, {});
  return {
    id: row.id,
    name: row.name,
    relativePath: row.relative_path,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    format: row.format,
    encoding: row.encoding,
    delimiter: row.delimiter,
    sheetName: row.sheet_name,
    sheets: meta.sheets ?? [],
    header: parseJson<string[]>(row.header, []),
    rowCount: row.row_count,
    duplicateOf: row.duplicate_of,
    contentConflict: row.content_conflict === 1,
    status: row.status,
    errorMessage: row.error_message
  };
}

export type { BatchRow, FileRow, AssetRow, DataSourceRow, VersionRow };
