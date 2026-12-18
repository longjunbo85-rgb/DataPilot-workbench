export interface Candidate {
  id: string;
  definition: string;
  unit: string | null;
  sourceRef: string;
  revision: number;
  createdAt: string;
}
export interface Field {
  assetId: string;
  assetName: string;
  assetVersionId: string;
  fieldKey: string;
  fieldName: string;
  revision: number;
  status: 'missing' | 'candidate' | 'conflict' | 'confirmed';
  suggestions: Array<{assetName: string; definition: string; unit: string; sourceRef: string; score: number; basis: string[]}>;
  candidates: Candidate[];
  decisions: Array<{
    id: string; candidateId: string; reason: string;
    revision: number; createdAt: string; actorId: string;
  }>;
  confirmed: Candidate | null;
  impact: Array<{ id: string; name: string; stale: boolean }>;
}
export interface Dictionary {
  items: Field[];
  coverage: { total: number; confirmed: number; missing: number; candidate: number; conflict: number };
}
export interface RelationInput {
  leftAssetId: string; leftVersionId: string; leftKeys: string[];
  rightAssetId: string; rightVersionId: string; rightKeys: string[];
  cardinality: '1:1' | '1:N' | 'N:1' | 'N:N';
  window?: { leftKey: string; rightKey: string; minDays: number; maxDays: number };
  knowledgeIds?: string[];
}
export interface RelationReport {
  leftRows: number; rightRows: number;
  leftDuplicates: number; rightDuplicates: number;
  leftMissing: number; rightMissing: number;
  leftUnmatched: number; rightUnmatched: number;
  leftInvalidDate: number; rightInvalidDate: number; leftCoverage: number; rightCoverage: number;
  leftExpansion: number; rightExpansion: number; issueCount: number; issuesTruncated: boolean;
  matchedPairs: number; blocked: boolean; warnings: string[];
  issues: Array<{blocking: boolean; kind: string; side: 'left' | 'right'; row: number; part: number; key: string}>;
}
export interface Relation extends RelationInput {
  id: string; label: string; status: 'candidate' | 'confirmed' | 'stale'; report: RelationReport;
  createdAt: string; reason: string | null; staleReasons: string[];
}
export interface Relations {
  items: Relation[]; hasMore: boolean;
  edges: Array<{from: string; to: string; type: 'relationship' | 'evidence' | 'knowledge';
    relationId: string; status: string}>;
}
export interface Suggestion {
  leftKey: string; rightKey: string; score: number; reason: string;
}
export interface Table {
  id: string; name: string; version: string; fields: Field[];
}
export const fieldId = (field: Field): string => JSON.stringify([field.assetId, field.assetVersionId, field.fieldKey]);

export function tablesOf(fields: Field[]): Table[] {
  const tables = new Map<string, Table>();
  for (const field of fields) {
    let table = tables.get(field.assetId);
    if (!table) {
      table = { id: field.assetId, name: field.assetName, version: field.assetVersionId, fields: [] };
      tables.set(field.assetId, table);
    }
    table.fields.push(field);
  }
  return [...tables.values()];
}
