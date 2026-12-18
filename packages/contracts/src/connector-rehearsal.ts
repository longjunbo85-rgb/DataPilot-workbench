/** 0.9.7-preview.1: locally rehearsed connector boundary. These are NOT real connection credentials or permits. */
export const CONNECTOR_REHEARSAL_SOURCE='mysql-orders-demo' as const;
export const CONNECTOR_REHEARSAL_CASES=['ready','denied','timeout','schema-drift','short-read'] as const;
export type ConnectorRehearsalCase=typeof CONNECTOR_REHEARSAL_CASES[number];
export type ConnectorRehearsalFailure='denied'|'timeout'|'schema-drift'|'short-read'|'fixture-unavailable';
export interface ConnectorFixture {
  sourceId: typeof CONNECTOR_REHEARSAL_SOURCE;
  family: 'mysql';
  mode: 'synthetic-read-only';
  table: string;
  revision: string;
  columns: Array<{key:string;sqlType:string}>;
  orderKey: string;
  schemaSha256: string;
  bytesSha256: string;
  byteLength: number;
  expectedRows: number;
}
export interface ConnectorCatalogue {
  mode: 'offline';
  fixture: ConnectorFixture;
  limits: {rows:number;bytes:number;probeMs:number;confirmationMs:number};
  realConnection: 'authorization-required';
  externalWrites: false;
}
export type ConnectorProbe =
  | {status:'ready';fixture:ConnectorFixture;readRows:number;totalFen:string;rows:Array<{line:number;cells:string[]}>;elapsedMs:number;
      confirmation:{id:string;fingerprint:string;expiresAt:string}}
  | {status:ConnectorRehearsalFailure;fixture:ConnectorFixture;readRows:number;elapsedMs:number;confirmation:null};
export interface ConnectorSnapshotReceipt {
  format: 'datapilot.connector-rehearsal.receipt.v1';
  id: string;
  mode: 'synthetic-read-only';
  fixture: ConnectorFixture;
  totalFen: string;
  projectId: string;
  localSourceId: string;
  batchId: string;
  assetId: string;
  versionId: string;
  assetSchemaHash: string;
  contentHash: string;
  rows: number;
  parts: Array<{ordinal:number;rows:number;sha256:string;bytes:number}>;
  snapshotAt: string;
  receiptSha256: string;
}
export type ConnectorSnapshot =
  | {status:'saved';id:string;projectId:string;receipt:ConnectorSnapshotReceipt}
  | {status:'interrupted'|'failed'|'inconsistent';id:string;projectId:string;receipt:null};
export interface ConnectorSnapshotResult {snapshot:ConnectorSnapshot;replayed:boolean}
