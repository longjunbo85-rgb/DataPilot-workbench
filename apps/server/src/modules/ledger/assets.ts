import {calculate} from './compute.js';
import {reconcileLedger,type LedgerInput} from '@datapilot/contracts';
import type {FastifyInstance} from 'fastify';
import type {AssetService} from '../assets/service.js';
import {AppError} from '../../errors.js';

export function registerLedgerAssets(app:FastifyInstance,service:AssetService){
  app.post<{Body:{input:LedgerInput;fixed:boolean;publish?:boolean;expectedHash?:string}}>('/api/v1/ledger/run',{bodyLimit:2*1024*1024},async req=>{
    try{
      const {input,fixed,publish,expectedHash}=req.body;
      if(typeof fixed!=='boolean')throw Error('请选择试算方案');
      const trial=calculate(input,fixed);
      const review=reconcileLedger(input,trial.rows);
      if(publish && (!review.passed || expectedHash!==trial.snapshot))throw Error('差异未解决或输入已过期，请重做核验');
      return {...trial,review,verified:publish===true && review.passed};
    }catch(err){
      throw new AppError(409,'VALIDATION_FAILED',err instanceof Error?err.message:'输入无效');
    }
  });
  app.get<{Params:{project:string;asset:string;version:string}}>('/api/v1/ledger/snapshot/:project/:asset/:version',async request=>{
    const {project,asset,version}=request.params;
    const detail=service.getAsset(project,asset);
    const v=detail.activeVersion?.version;
    if(!v||v.id!==version)throw new AppError(409,'VALIDATION_FAILED','资产版本已变化，请重新选择');
    if(v.coverage.scannedRows>5000||v.coverage.rejectedRows||v.coverage.missingParts||v.coverage.unreadRanges.length)
      throw new AppError(409,'VALIDATION_FAILED','核对限每表 5,000 行，请先处理缺片、拒绝行及未读区间');
    const rows:string[][]=[], lines:string[]=[];
    service.iterateVersionRows(project,version,r=>{
      rows.push(detail.fields.map(f=>r.r[f.stableKey]??''));
      lines.push('分片 '+(r.p+1)+' · 行 '+r.s);
    });
    if(rows.length!==v.coverage.scannedRows)throw new AppError(409,'VALIDATION_FAILED','读取行数与资产不符');
    return {name:detail.name,headings:detail.fields.map(f=>f.name),rows,lines,project,asset,version,hash:v.contentHash};
  });
}
