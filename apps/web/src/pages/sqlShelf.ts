/** Local editor memory, not a server authorisation, business receipt or result cache. */
export type QuerySource = {
  projectId: string; assetId: string; versionId: string; versionNumber: number;
  schemaHash: string; contentHash: string;
};
export type QueryEntry = { id: string; title: string; sql: string; at: string; source?: QuerySource };
type Shelf = { drafts: QueryEntry[]; recent: QueryEntry[] };
const key = (project: string, asset: string) => 'dp:sql-shelf:1:' + encodeURIComponent(project) + ':' + encodeURIComponent(asset);
const blank = (): Shelf => ({ drafts: [], recent: [] });
export const QUERY_SHELF_EVENT = 'dp-sql-shelf-change';
const selfId = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 128;
const hash = (x: unknown): x is string => typeof x === 'string' && /^[a-fA-F0-9]{64}$/.test(x);
function sourcePin(x: unknown): x is QuerySource {
  if (!x || typeof x !== 'object') return false;
  const v = x as Record<string, unknown>;
  return selfId(v.projectId) && selfId(v.assetId) && selfId(v.versionId) &&
    Number.isSafeInteger(v.versionNumber) && (v.versionNumber as number) > 0 &&
    hash(v.schemaHash) && hash(v.contentHash);
}
function copyPin(x: QuerySource): QuerySource {
  return {projectId:x.projectId, assetId:x.assetId, versionId:x.versionId, versionNumber:x.versionNumber,
    schemaHash:x.schemaHash, contentHash:x.contentHash};
}
export type ReuseState = 'exact'|'changed'|'legacy'|'blocked';
export function reuseState(saved: QuerySource | undefined, current: QuerySource): ReuseState {
  if (!sourcePin(current)) return 'blocked';
  if (saved === undefined) return 'legacy';
  if (!sourcePin(saved) || saved.projectId !== current.projectId || saved.assetId !== current.assetId) return 'blocked';
  if (saved.versionId !== current.versionId) return 'changed';
  return saved.schemaHash === current.schemaHash && saved.contentHash === current.contentHash &&
    saved.versionNumber === current.versionNumber ? 'exact' : 'blocked';
}
export const canLoadQuery = (s: ReuseState, reviewed: boolean) =>
  s === 'exact' || ((s === 'changed' || s === 'legacy') && reviewed);
function entry(x: unknown, project: string, asset: string): x is QueryEntry {
  if (!x || typeof x !== 'object') return false;
  const e = x as Record<string, unknown>;
  return selfId(e.id) && e.id.length <= 100 && typeof e.title === 'string' &&
    e.title.length > 0 && e.title.length <= 80 && typeof e.sql === 'string' &&
    !!e.sql.trim() && e.sql.length <= 4096 && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at)) &&
    (!('source' in e) || (sourcePin(e.source) && e.source.projectId === project && e.source.assetId === asset));
}
export function readShelf(storage: Pick<Storage, 'getItem'>, project: string, asset: string): Shelf {
  try {
    const raw = storage.getItem(key(project, asset));
    if (!raw || raw.length > 200000) return blank();
    const value = JSON.parse(raw) as Partial<Shelf>;
    const list = (items: unknown) => Array.isArray(items) ?
      items.filter((v): v is QueryEntry => entry(v, project, asset)).slice(0,12).map(({id,title,sql,at,source}) =>
        ({id,title,sql,at,...(source ? {source:copyPin(source)} : {})})) : [];
    return {drafts:list(value.drafts), recent:list(value.recent)};
  } catch { return blank(); }
}
export function writeShelf(
  storage: Pick<Storage, 'getItem' | 'setItem'>, project: string, asset: string,
  kind: keyof Shelf, sql: string, title = '', when = new Date(), source?: QuerySource
): boolean {
  try {
    if (!sql.trim() || sql.length > 4096 || (kind === 'drafts' && !title.trim())) return false;
    if (source !== undefined && (!sourcePin(source) || source.projectId !== project || source.assetId !== asset)) return false;
    const shelf = readShelf(storage, project, asset);
    const name = (kind === 'drafts' ? title.trim() : sql.trim().replace(/\s+/g, ' ')).slice(0, 80);
    const kept = shelf[kind].filter(x => {
      const sameSource = source ? reuseState(x.source, source) === 'exact' : x.source === undefined;
      return !sameSource || (kind === 'drafts' ? x.title !== name : x.sql !== sql);
    });
    shelf[kind] = [{id:crypto.randomUUID(), title:name, sql, at:when.toISOString(),
      ...(source ? {source:copyPin(source)} : {})}, ...kept].slice(0,12);
    storage.setItem(key(project, asset), JSON.stringify(shelf));
    return true;
  } catch { return false; }
}
export function logSuccessfulQuery(project: string, asset: string, sql: string, source: QuerySource): void {
  try {
    if (writeShelf(window.localStorage, project, asset, 'recent', sql, '', new Date(), source)) {
      window.dispatchEvent(new Event(QUERY_SHELF_EVENT));
    }
  } catch { /* Storage can be unavailable; never affect a real query. */ }
}
