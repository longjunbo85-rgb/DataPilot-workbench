import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { invalid, object, requireProject } from '../etl/engine.js';
import type { AgentDeps } from '../local-agent/model.js';
import { registerA05Rehearsal } from '../a05-rehearsal/routes.js';
import { readA05Readiness } from './a05-readiness.js';

type Project = {Params:{projectId:string}};
export function registerA05Readiness(app: FastifyInstance, deps: AgentDeps, root: string,server:{host:string;port:number}) {
  registerA05Rehearsal(app,deps,root,server);
  app.get<Project>('/api/v1/projects/:projectId/agent/a05-preflight',{
    schema:{params:projectScopedParamSchema},bodyLimit:512
  },async(req,reply)=>{
    reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
    const site = req.headers['sec-fetch-site'];
    if (site === 'cross-site' || site === 'same-site') {
      throw new AppError(403,'FORBIDDEN','A05 预检只接受当前同源工作台的请求。');
    }
    object(req.query,[]);
    if (req.body !== undefined || (req.headers['content-length'] && req.headers['content-length'] !== '0') ||
        req.headers['transfer-encoding']) invalid('A05 只读预检不接受请求内容。');
    requireProject(deps,req.params.projectId);
    return success(readA05Readiness(root,req.params.projectId),req.id);
  });
}
