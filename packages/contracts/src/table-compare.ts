/**
 * P03 deliberately does not reuse signed 1:N relationship policy. These
 * transient comparisons are read-only, local, and bound to two versions.
 */
export const COMPARE_MAX_ROWS = 5_000;
export const COMPARE_MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const COMPARE_MAX_FIELDS = 8;
export const COMPARE_MAX_DETAIL_GROUPS = 200;
export const COMPARE_MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const COMPARE_CATEGORIES = [
  'equal', 'different', 'only_left', 'only_right', 'conflict', 'missing_key', 'invalid_key'
] as const;
export type CompareCategory = typeof COMPARE_CATEGORIES[number];
export type CompareScalar = string | number | boolean | null;
export type CompareSide = {assetId:string;versionId:string;keyField:string};
export type CompareFields = {leftField:string;rightField:string};
export type CompareSettings = {left:CompareSide;right:CompareSide;fields:CompareFields[];trim:boolean};
export type CompareSource = {assetId:string;versionId:string;assetName:string;keyName:string;fieldNames:string[];files:{file:string;sheet:string|null}[]};
export type CompareRow = {file:string;sheet:string|null;row:number;record:number;key:CompareScalar;values:CompareScalar[]};
export type CompareGroup = {
  category:CompareCategory;
  left:CompareRow[];
  right:CompareRow[];
  reasons:string[];
  changedFields:number[];
  /** True only on a presentation-only detail sample of a larger group. */
  previewOnly?:boolean;
};
type Sides={left:number;right:number};
export type CompareSummary={
  counts:Record<CompareCategory,Sides>;
  physical:Sides;
  uniqueOriginalNonblankKeys:Sides;
  uniqueMatchingKeys:Sides;
  joinedPairs:{equal:number;different:number};
};
export type ComparePreflight={
  stamp:string;left:CompareSource;right:CompareSource;summary:CompareSummary;
  samples:{left:CompareRow[];right:CompareRow[]};
  conflicts?:CompareGroup[];
};
export type CompareResult=ComparePreflight&{details:CompareGroup[];totalGroups:number;truncated:boolean};
