import type { EvidenceCoordinate,EvidenceInput,MetricEvidenceTarget } from './metric-evidence.js';
import type { ProjectImpactSource } from './project-impact.js';
import type { ProjectSearchRef } from './project-search.js';

export type TrustedQaEntry='explain'|'definition'|'difference'|'impact';
export type TrustedEvidenceTarget=Exclude<MetricEvidenceTarget,{origin:'trial'}>;
export type TrustedRepairRef={id:string;sha256:string};
export type TrustedQaRequest={
  entry:TrustedQaEntry;question?:string;target?:TrustedEvidenceTarget;subjectId?:string;
  repair?:TrustedRepairRef;impact?:ProjectImpactSource;
};
/** These are read-only pointers; none is an execution request or capability. */
export type TrustedQaReference=
  | {type:'evidence';target:TrustedEvidenceTarget}
  | {type:'search';reference:ProjectSearchRef}
  | ({type:'repair';side:'before'|'after'|'detail'}&TrustedRepairRef)
  | {type:'impact';source:ProjectImpactSource};
export type TrustedQaValue={
  label:string;value:string;unit:'元'|'%'|'笔'|'行'|'项';
  /** JSON Pointer into the exact original report, or into repair detail. */
  field:string;basis:TrustedQaReference;
};
export type TrustedQaStatement={
  kind:'fact'|'assumption'|'suggestion'|'missing';
  text:string;values:TrustedQaValue[];references:TrustedQaReference[];
};
export interface TrustedQaResult {
  projectId:string;entry:TrustedQaEntry;state:'verified'|'historical'|'missing';title:string;
  statements:TrustedQaStatement[];checkedAt:string;
  coordinates:EvidenceCoordinate[];coordinatesLimited:boolean;usedForExecution:false;models:false;
}
export type TrustedRepairListItem=TrustedRepairRef&{
  from:string;asOf:string;confirmedAt:string;subjects:string[];subjectsLimited:boolean;
};
export type TrustedRepairList={projectId:string;items:TrustedRepairListItem[];limited:boolean;readOnly:true};
export type TrustedRepairLine={id:string;coordinate:EvidenceCoordinate};
export type TrustedRepairContract=TrustedRepairLine&{
  contractAmount:string;receiptCount:number;extraCopies:number;extraAmount:string;receipts:TrustedRepairLine[];
};
export type TrustedRepairMetric={
  contractAmount:string;receiptAmount:string;contractCount:number;receiptCount:number;ratePct:string|null;
};
export type TrustedRepairSubject={
  subjectId:string;coordinate:EvidenceCoordinate;before:TrustedRepairMetric;after:TrustedRepairMetric;
  extraAmount:string;contracts:TrustedRepairContract[];
};
export type TrustedRepairPin=EvidenceInput&{schemaHash:string;coordinateHash:string};
export type TrustedRepairPayload={
  format:'datapilot.trusted-repair.v1';projectId:string;from:string;asOf:string;unit:'元';timezone:'Asia/Shanghai';
  scopeHash:string;planHash:string;proofHash:string;beforeFingerprint:string;afterFingerprint:string;
  beforeMode:'detail-join';afterMode:'contract-grain';differenceCount:number;
  inputs:TrustedRepairPin[];relationships:ProjectSearchRef[];relationshipHashes:string[];
  subjects:TrustedRepairSubject[];
};
export type TrustedRepairDetail=TrustedRepairPayload&{
  reference:TrustedRepairRef;confirmedAt:string;state:'historical';usedForExecution:false;
  coordinates:EvidenceCoordinate[];coordinatesLimited:boolean;
};
