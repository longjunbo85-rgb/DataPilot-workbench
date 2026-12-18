import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import type { ProjectRepository } from '../projects/repository.js';
import type { AssetService } from '../assets/service.js';
import { parsePilot, pilotRequest, PILOT_LIMITS as limits } from './parser.js';
import type { PilotRequest } from './parser.js';
import type { WorkerInput, WorkerOutput, WorkerReply } from './worker.js';

interface PilotDeps {
  assets: Pick<AssetService, 'getAsset'|'iterateVersionRows'|'listDataSources'>;
  projects: Pick<ProjectRepository,'findById'>;
}

export function isolatedSelect(
  input:WorkerInput, signal:AbortSignal, deadlineMs:number
):Promise<WorkerOutput> {
  const timeout = () => new AppError(504,'VALIDATION_FAILED','试算超时，请缩小输入范围');
  const canceled = () => new AppError(409,'VALIDATION_FAILED','本次试算已中止');
  const unavailable = () => new AppError(503,'STORAGE_UNAVAILABLE','隔离试算进程未完成，请稍后重试');
  if (signal.aborted) return Promise.reject(canceled());
  if (deadlineMs <= 0) return Promise.reject(timeout());
  return new Promise((resolve,reject) => {
    const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js',import.meta.url));
    const child = fork(worker,[],{
      env: process.platform === 'win32' ? { SystemRoot:process.env.SystemRoot } : {},
      stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced',
      execArgv:['--permission','--allow-fs-read='+worker,'--max-old-space-size=64','--no-warnings']
    });
    let done = false;
    const stop = (e:AppError | null, output?:WorkerOutput) => {
      if (done) return;
      done=true;
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      if (e) {
        if (child.pid && child.exitCode===null && child.signalCode===null) child.kill();
        reject(e);
      } else resolve(output!);
    };
    const abort = () => stop(canceled());
    const timer = setTimeout(()=>stop(timeout()),deadlineMs);
    signal.addEventListener('abort',abort,{once:true});
    child.once('error',()=>stop(unavailable()));
    child.once('exit',()=>stop(unavailable()));
    child.once('message',(reply:WorkerReply)=>{
      if (reply.ok) stop(null,reply.output);
      else if (reply.reason==='size') stop(new AppError(422,'VALIDATION_FAILED','结果超过 1 MiB，请减小 LIMIT 或减少输出列'));
      else stop(unavailable());
    });
    child.send(input,err=>{ if(err) stop(unavailable()); });
  });
}

function resolve(deps:PilotDeps,projectId:string,request:PilotRequest) {
  const project = deps.projects.findById(projectId);
  if (!project) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
  if (project.status!=='active') throw new AppError(409,'PROJECT_ARCHIVED','归档项目无法试算');
  const detail = deps.assets.getAsset(projectId,request.assetId);
  const version = detail.activeVersion?.version;
  if (!version || detail.projectId!==projectId || detail.id!==request.assetId ||
      version.assetId!==request.assetId || version.id!==request.assetVersionId || version.status!=='sealed') {
    throw new AppError(409,'VALIDATION_FAILED','资产活动版本已变化，请重新选择');
  }
  if (!deps.assets.listDataSources(projectId).some(s=>s.id===detail.sourceId && s.status==='enabled')) {
    throw new AppError(409,'VALIDATION_FAILED','该资产的数据源不可用');
  }
  const coverage = version.coverage;
  if (coverage.missingParts || coverage.rejectedRows || coverage.unreadRanges.length ||
      !detail.activeVersion?.profileCoverage.fullScan ||
      (coverage.declaredParts!==null && coverage.declaredParts!==coverage.acceptedParts)) {
    throw new AppError(409,'VALIDATION_FAILED','请先处理缺片、拒绝行及未读取区间');
  }
  if (coverage.scannedRows > limits.sourceRows) {
    throw new AppError(422,'VALIDATION_FAILED','只读试算每次最多扫描 5,000 行，请使用小表');
  }
  return {detail,version};
}

/** No raw database handle is passed to the worker, only version-checked selected cells. */
export async function runPilot(deps:PilotDeps,projectId:string,body:unknown,signal:AbortSignal) {
  const started = performance.now();
  const request = pilotRequest(body);
  const {detail,version} = resolve(deps,projectId,request);
  const {fields,plan}=parsePilot(request.sql, request.params.length, detail.fields.map(f=>f.stableKey));
  const records:WorkerInput['records']=[];
  const coordinates:Array<{part:number;row:number;recordNumber:number}>=[];
  // Same business fingerprint as RowStoreWriter; coordinates are tracked separately.
  const hash = createHash('sha256');
  const inconsistent=()=>new AppError(409,'VALIDATION_FAILED','输入内容与已封存的版本不一致，请复核源文件');
  let bytes=0;
  const scan = deps.assets.iterateVersionRows(projectId,version.id,r=>{
    const line=JSON.stringify({r:r.r,e:r.e??null})+'\n';
    bytes+=Buffer.byteLength(line,'utf8');
    if (bytes>limits.sourceBytes || records.length>=limits.sourceRows) {
      throw new AppError(422,'VALIDATION_FAILED','只读试算限 5,000 行、4 MiB 规范化内容，请使用较小的资产');
    }
    if (performance.now()-started > limits.timeoutMs) {
      throw new AppError(504,'VALIDATION_FAILED','读取版本超时，请缩小输入范围');
    }
    hash.update(line);
    if (r.n!==records.length+1 || !Number.isSafeInteger(r.p) || r.p<0 ||
        !Number.isSafeInteger(r.s) || r.s<1) throw inconsistent();
    records.push(fields.map(key=>{
      const raw = r.r[key] ?? null;
      if (raw!==null && (typeof raw!=='string' || raw.includes('\0') || Buffer.from(raw).toString()!==raw)) {
        throw new AppError(422,'VALIDATION_FAILED','该字段含无法无损试算的字符');
      }
      return raw;
    }));
    coordinates.push({part:r.p+1,row:r.s,recordNumber:r.n});
  });
  if (records.length!==version.coverage.scannedRows || scan.rowCount!==records.length ||
      hash.digest('hex')!==version.contentHash || coordinates.some(c=>!scan.partsByOrdinal.has(c.part-1))) {
    throw inconsistent();
  }
  const {indexes,rows,truncated} = await isolatedSelect(
    {records,plan,width:fields.length,params:request.params,maxResultBytes:limits.resultBytes},
    signal,limits.timeoutMs-(performance.now()-started));
  const latest=resolve(deps,projectId,request).version;
  if (latest.contentHash!==version.contentHash || latest.schemaHash!==version.schemaHash) throw inconsistent();
  const source = {
    projectId,assetId:detail.id,assetVersionId:version.id,
    schemaHash:version.schemaHash,contentHash:version.contentHash,
    scannedRows:records.length,completeness:detail.completeness,fields
  };
  const lineage = indexes.map(i=>coordinates[i]!);
  const fingerprint=createHash('sha256').update(JSON.stringify({
    source,plan,params:request.params,rows,lineage,truncated
  })).digest('hex');
  return {
    executionId:randomUUID(), fingerprint, sql:request.sql, columns:plan.columns.map(i=>fields[i]!),
    rows, truncated, limit:plan.limit, source, lineage, elapsedMs:Math.ceil(performance.now()-started), limits
  };
}

export function registerPilotRoutes(app:FastifyInstance,deps:PilotDeps):void {
  let running=0;
  app.post<{Params:{projectId:string}}>(
    '/api/v1/projects/:projectId/sql/pilots',
    {schema:{params:projectScopedParamSchema},bodyLimit:40*1024},
    async (request,reply)=>{
      if (running>=limits.concurrent) throw new AppError(429,'VALIDATION_FAILED','并发试算已满，请稍后重试',{retryable:true});
      const controller = new AbortController();
      const abort=()=>controller.abort();
      reply.raw.once('close',abort);
      running++;
      try {
        const result=await runPilot(deps,request.params.projectId,request.body,controller.signal);
        reply.header('Cache-Control','no-store');
        return success(result,request.id);
      } finally {
        running--;
        reply.raw.removeListener('close',abort);
      }
    }
  );
}
