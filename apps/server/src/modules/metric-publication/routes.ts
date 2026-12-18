import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { getPublication, listPublications, publishLocal, type PublicationDeps } from './service.js';

const root='/api/v1/projects/:projectId/metrics';
const archive=root+'/publications';
const confirm=root+'/definitions/:definitionId/receipts/:receiptId/publish';
type Project={projectId:string};
type Release=Project & {definitionId:string;receiptId:string};
type RecordKey=Project & {publicationId:string};
function options(extra:string[]) {
  const names=['projectId',...extra];
  return {bodyLimit:4*1024,schema:{params:{
    type:'object',additionalProperties:false,required:names,
    properties:Object.fromEntries(names.map(key=>[key,projectScopedParamSchema.properties.projectId]))
  }}};
}

/** Separate, explicitly registered project archive. Never modifies registry or asset records. */
export function registerMetricPublicationRoutes(app:FastifyInstance,d:PublicationDeps) {
  app.post<{Params:Release}>(confirm,options(['definitionId','receiptId']),async(req,reply)=>{
    reply.header('Cache-Control','no-store'); object(req.query,[]);
    const {projectId,definitionId,receiptId}=req.params;
    const result=publishLocal(d,projectId,definitionId,receiptId,req.body);
    return reply.code(result.created?201:200).send(success(result,req.id));
  });
  app.get<{Params:Project}>(archive,options([]),async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(listPublications(d,req.params.projectId,req.query),req.id);
  });
  app.get<{Params:RecordKey}>(archive+'/:publicationId',options(['publicationId']),async(req,reply)=>{
    reply.header('Cache-Control','no-store'); object(req.query,[]);
    return success(getPublication(d,req.params.projectId,req.params.publicationId),req.id);
  });
}
