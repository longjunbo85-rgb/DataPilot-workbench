import { statfsSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { invalid } from '../etl/engine.js';

/** Only this built-in, serial, local template is executable. An external name
 * is a catalogue entry, NOT a driver, a verified connection or an action. */
const TOOLS=['project.counts','metric.verify','reference.summary'] as const;
export type Tool=typeof TOOLS[number];
export const WORKFLOW_TEMPLATE_ID='metric-check-v1';
const external=[
  ['mysql','MySQL'],['postgresql','PostgreSQL'],['ssh','SSH'],['hdfs','HDFS'],
  ['hive','Hive'],['spark','Spark'],['yarn','YARN'],['datax','DataX'],
  ['dolphinscheduler','DolphinScheduler'],['cloudera-manager','Cloudera Manager']
] as const;
type Capability={
  id:string; name:string; state:'local-read-only'|'authorization-required'; tools:Tool[];
};
interface Limit {
  minParallelism:number;
  minFreeMemoryMiB:number;
  minFreeDiskMiB:number;
  maxRssMiB:number;
}
// Conservative headroom for one synchronous local node at a time. These
// thresholds are policy, not measured task costs or a resource reservation.
const limits:Record<Tool,Limit>={
  'project.counts':{minParallelism:1,minFreeMemoryMiB:256,minFreeDiskMiB:128,maxRssMiB:768},
  'metric.verify':{minParallelism:1,minFreeMemoryMiB:512,minFreeDiskMiB:256,maxRssMiB:768},
  'reference.summary':{minParallelism:1,minFreeMemoryMiB:256,minFreeDiskMiB:128,maxRssMiB:768}
};
const TTL_MS=15_000;
const MIB=1024*1024;
const fields=['sampledAt','parallelism','freeMemoryMiB','freeDiskMiB','rssMiB'] as const;
export type ResourceSample=Record<typeof fields[number],number>;
export type GateReason='unknown'|'stale'|'synthetic'|'cpu'|'memory'|'disk'|'rss';
export type Gate=Readonly<{
  tool:Tool;
  allowed:boolean;
  reason:GateReason|null;
  source:'local'|'synthetic'|'unknown';
  state:'fresh'|'stale'|'unknown';
  ttlMs:number;
} & Record<typeof fields[number],number|null>>;

export function workflowTool(value:unknown):Tool {
  if (value!=='project.counts' && value!=='metric.verify' && value!=='reference.summary') {
    invalid('只支持本机固定工作流内的三个只读步骤');
  }
  return value;
}
export function workflowTemplate(id:unknown) {
  if (id!==WORKFLOW_TEMPLATE_ID) invalid('不可使用其他模板、外部目标或自定义动作');
  return {template:WORKFLOW_TEMPLATE_ID,mode:'local-read-only',maxConcurrent:1,tools:[...TOOLS]} as const;
}

function valid(sample:unknown):sample is ResourceSample {
  if (!sample || typeof sample!=='object' || Array.isArray(sample) ||
      Object.keys(sample).length!==fields.length) return false;
  return fields.every(k=>{
    const v=Object.getOwnPropertyDescriptor(sample,k)?.value;
    return typeof v==='number' && Number.isSafeInteger(v) && v>=(k==='sampledAt' || k==='rssMiB'?1:0);
  });
}
function unavailable(tool:Tool,source:'unknown'|'synthetic'):Gate {
  return Object.freeze({tool,source,allowed:false,reason:'unknown',state:'unknown',ttlMs:TTL_MS,
    sampledAt:null,parallelism:null,freeMemoryMiB:null,freeDiskMiB:null,rssMiB:null});
}
function evaluate(input:Tool,sample:unknown,source:'local'|'synthetic',now:number):Gate {
  const tool=workflowTool(input);
  if (!valid(sample) || !Number.isSafeInteger(now) || sample.sampledAt>now) {
    return unavailable(tool,source==='synthetic'?'synthetic':'unknown');
  }
  const {sampledAt,parallelism,freeMemoryMiB,freeDiskMiB,rssMiB}=sample;
  const l=limits[tool];
  const stale=now-sampledAt>=TTL_MS;
  const reason=stale?'stale':
    parallelism<l.minParallelism?'cpu':
    freeMemoryMiB<l.minFreeMemoryMiB?'memory':
    freeDiskMiB<l.minFreeDiskMiB?'disk':
    rssMiB>l.maxRssMiB?'rss':
    source==='synthetic'?'synthetic':null;
  return Object.freeze({tool,source,allowed:reason===null,reason,state:stale?'stale':'fresh',
    ttlMs:TTL_MS,sampledAt,parallelism,freeMemoryMiB,freeDiskMiB,rssMiB});
}

/** Read-only OS snapshot. Disk headroom refers to the local SQLite receipt
 * volume, not a guessed working directory. Never return paths, user names,
 * process names, host ids, network interfaces, errors or credentials.
 * Parallelism reports capacity; it is not a CPU utilization estimate. */
function sampleLocal(db:DatabaseSync):ResourceSample|null {
  try {
    if (!(db instanceof DatabaseSync)) return null;
    const sampledAt=Date.now();
    const file=db.location();
    if (!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
        (process.platform==='win32' && !/^[A-Za-z]:[\\/]/.test(file))) return null;
    const volume=statfsSync(path.dirname(file),{bigint:true});
    if (volume.bsize<=0n || volume.bavail<0n) return null;
    const freeDiskMiB=Number(volume.bsize*volume.bavail/BigInt(MIB));
    const freeMemoryMiB=Math.floor(Math.min(freemem(),process.availableMemory())/MIB);
    const rssMiB=Math.ceil(process.memoryUsage.rss()/MIB);
    return {sampledAt,parallelism:availableParallelism(),freeMemoryMiB,freeDiskMiB,rssMiB};
  } catch {
    return null;
  }
}

/** For isolated tests only. No HTTP input or environment flag selects this.
 * Even a well-formed passing sample is never authority to dispatch. */
export function inspectSyntheticGate(tool:Tool,sample:unknown):Gate {
  return evaluate(tool,sample,'synthetic',Date.now());
}

// A snapshot from a GET, a historical receipt, a mock, a different connection
// or a deserialized clone cannot be used as an execution permit.
const permits=new WeakMap<Gate,{db:DatabaseSync;monotonic:bigint}>();
export function inspectLocalGate(input:Tool,db:DatabaseSync):Gate {
  const tool=workflowTool(input);
  const monotonic=process.hrtime.bigint();
  const gate=evaluate(tool,sampleLocal(db),'local',Date.now());
  if (gate.allowed && db.isTransaction) {
    permits.set(gate,{db,monotonic});
    queueMicrotask(()=>permits.delete(gate));
  }
  return gate;
}

/** Consume at most once, immediately before the fixed read, inside the same
 * synchronous IMMEDIATE transaction as the orchestrator's own revision,
 * authorization, dependency and receipt checks. No await between them. */
export function usableGate(gate:Gate,tool:Tool,db:DatabaseSync):boolean {
  const proof=permits.get(gate);
  if (!proof) return false;
  permits.delete(gate);
  if (proof.db!==db || !db.isTransaction || gate.tool!==tool || !gate.allowed ||
      gate.source!=='local' || gate.state!=='fresh' || gate.sampledAt===null) return false;
  const age=Date.now()-gate.sampledAt;
  const elapsed=process.hrtime.bigint()-proof.monotonic;
  return Number.isSafeInteger(age) && age>=0 && age<TTL_MS &&
    elapsed>=0n && elapsed<BigInt(TTL_MS)*1_000_000n;
}

export function describeWorkflowGate(db:DatabaseSync) {
  const template=workflowTemplate(WORKFLOW_TEMPLATE_ID);
  const sample=sampleLocal(db),now=Date.now();
  const gates=TOOLS.map(tool=>evaluate(tool,sample,'local',now));
  const capabilities:Capability[]=[{id:'local',name:'本机只读',state:'local-read-only',tools:[...TOOLS]}];
  for (const [id,name] of external) capabilities.push({id,name,state:'authorization-required',tools:[]});
  return {...template,gates,capabilities,limits:{
    'project.counts':{...limits['project.counts']},
    'metric.verify':{...limits['metric.verify']},
    'reference.summary':{...limits['reference.summary']}
  }};
}
