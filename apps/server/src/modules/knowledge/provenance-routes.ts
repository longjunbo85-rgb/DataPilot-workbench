import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { object } from '../etl/engine.js';
import { provenanceReference,searchProvenance } from './provenance.js';

type Project={projectId:string};
type Exact=Project & {kind:string;id:string};
const root='/api/v1/projects/:projectId/knowledge';
export function registerProvenanceRoutes(app:FastifyInstance,db:DatabaseSync) {
  app.post<{Params:Project}>(root+'/search',{schema:{params:projectScopedParamSchema},bodyLimit:4096},async(req,rep)=>{
    rep.header('Cache-Control','no-store');
    object(req.query,[]);
    return success(searchProvenance(db,req.params.projectId,req.body),req.id);
  });
  app.get<{Params:Exact}>(root+'/references/:kind/:id',async(req,rep)=>{
    rep.header('Cache-Control','no-store');
    object(req.query,[]);
    const {projectId,kind,id}=req.params;
    return success(provenanceReference(db,projectId,kind,id),req.id);
  });
}
