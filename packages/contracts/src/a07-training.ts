/** Fixed offline A07 course experiment, not an external connection or assessment of a real student. */
export type A07Table='units'|'funding'|'receipts';
export const A07_ORDER=['units','funding','receipts'] as const;
export const A07_ACTIONS=['import','preview','clean','sign','seal'] as const;
export type A07Action=typeof A07_ACTIONS[number];
export type A07Phase='start'|'importing'|'imported'|'previewed'|'cleaning'|'cleaned'|'signed'|'completed'|'blocked';
export type A07File={name:string;table:A07Table;ordinal:number;rows:number;bytes:number;sha256:string;columns:string[]};
export interface A07Material {
  version:'a07-v1';title:string;timezone:'Asia/Shanghai';encoding:'UTF-8';files:A07File[];manifestSha256:string;
}
export type A07AssetPin={assetId:string;versionId:string;schemaHash:string;contentHash:string;rows:number;table:A07Table;
  originalParts:Array<{ordinal:number;sha256:string;rows:number;name:string}>};
export type A07Raw=Record<A07Table,A07AssetPin>;
export type A07Preview={planId:string;baseVersionId:string;inputRows:number;outputRows:number;removed:number;conflicts:number;drop:{part:number;row:number}|null};
export type A07Clean={asset:A07AssetPin;parentVersionId:string;removed:number;keptSource:Array<{part:number;row:number}>};
export type A07Signature={relationships:[string,string];fields:number;hash:string;unit:'元'};
export type A07Row={subjectId:string;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;ratePct:string|null};
export type A07ComparePoint={from:string;asOf:string;mode:'detail-join'|'contract-grain';
  status:'mismatch'|'matched';sqlRows:A07Row[];ledgerRows:A07Row[];fingerprint:string};
export type A07Comparison={wrong:A07ComparePoint;june:A07ComparePoint;july:A07ComparePoint;
  duplicateContract:{contractId:string;overcount:string;sources:Array<{table:string;part:number;row:number}>};
  comparisonHash:string};
export type A07Evidence={format:'datapilot.a07.anonymous-receipt.v1';synthetic:true;timezone:'Asia/Shanghai';
  fixtureRevision:string;fixtureHash:string;
  raw:Array<{table:A07Table;rows:number;schemaHash:string;contentHash:string;files:A07AssetPin['originalParts']}>;
  cleaned:{rows:number;removed:number;contentHash:string;schemaHash:string;parentContentHash:string;dropped:{part:number;row:number};keptSource:A07Clean['keptSource']};
  signed:{unit:'元';relationships:2;fields:number;bindingSha256:string};
  comparison:A07Comparison;nativeReceiptHashes:[string,string];at:string;evidenceSha256:string};
export type A07State={projectId:string;revision:number;phase:A07Phase;at:string;
  raw:A07Raw|null;preview:A07Preview|null;clean:A07Clean|null;signed:A07Signature|null;evidence:A07Evidence|null;problem:string|null;learner?:A07LearnerProgress};
export type A07LearnerCode='query-evidence'|'zero-denominator'|'contract-grain'|'receipt-window'|'ratio'|'matched';
export type A07Prediction={june:[A07Row,A07Row];july:[A07Row,A07Row]};
export type A07LearnerRows=Array<{receiptId:string;amount:string;part:number;row:number}>;
export type A07LearnerHeader={sequence:number;at:string;passed:boolean;code:A07LearnerCode;querySha256:string;attemptSha256:string};
export type A07LearnerProgress={mode:'learner';attemptCount:number;maxAttempts:number;latest:A07LearnerHeader|null;canReveal:boolean;canSeal:boolean};
export type A07LearnerAttempt=A07LearnerHeader & {requestId:string;sql:string;predicted:A07Prediction;queryRows:A07LearnerRows};
export type A07LearnerView={projectId:string;progress:A07LearnerProgress;attempts:A07LearnerAttempt[]};
export type A07LearnerSubmit={projectId:string;progress:A07LearnerProgress;attempt:A07LearnerAttempt;replayed:boolean};

