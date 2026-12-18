import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {projectScopedParamSchema} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {object} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {repaymentReport} from './report.js';
import {repaymentDrill,repaymentOffers,repaymentRows,repaymentSeries} from './service.js';
import {tripleDetail,tripleOffers,tripleSeries} from './triple.js';
import {tripleReport} from './triple-report.js';

const root='/api/v1/projects/:projectId/metrics/analysis/repayment';
const triple='/api/v1/projects/:projectId/metrics/analysis/triple-repayment';
type Params={projectId:string};
const options={schema:{params:projectScopedParamSchema},bodyLimit:16*1024};
const local=(r:FastifyRequest,reply:FastifyReply)=>{
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  if(r.headers['sec-fetch-site']==='cross-site'||r.headers['sec-fetch-site']==='same-site')
    throw new AppError(403,'FORBIDDEN','回执分析仅供本地工作台访问。');
  object(r.query,[]);
};
export function registerRepaymentAnalysis(app:FastifyInstance,d:EtlDeps){
  app.get<{Params:Params}>(root,options,async(r,reply)=>{
    local(r,reply);
    return success(repaymentOffers(d,r.params.projectId),r.id);
  });
  for(const [path,read] of [['series',repaymentSeries],['drill',repaymentDrill],['rows',repaymentRows],['report',repaymentReport]] as const)
    app.post<{Params:Params}>(root+'/'+path,options,async(r,reply)=>{
      local(r,reply);
      return success(read(d,r.params.projectId,r.body),r.id);
    });
  app.get<{Params:Params}>(triple,options,async(r,reply)=>{
    local(r,reply);return success(tripleOffers(d,r.params.projectId),r.id);
  });
  for(const [path,read] of [['series',tripleSeries],['detail',tripleDetail],['report',tripleReport]] as const)
    app.post<{Params:Params}>(triple+'/'+path,options,async(r,reply)=>{
      local(r,reply);return success(read(d,r.params.projectId,r.body),r.id);
    });
}
