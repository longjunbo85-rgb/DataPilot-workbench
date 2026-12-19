import { registerLearningCatalog } from './r3-knowledge/catalog.js';
import { registerR3DataRoutes } from './r3-data/routes.js';
import { registerR3Store } from './r3-store/routes.js';
import {studioRoutes} from './studio.js'
import { registerA07Routes } from './modules/a07-training/routes.js';
import { A07Training } from './modules/a07-training/service.js';
import { registerLocalTrainingRoutes } from './modules/local-training/routes.js';
import { registerEngineeringA08Routes } from './modules/local-a08/routes.js';
import { registerA08WorkflowRoutes } from './modules/local-a08/workflow-routes.js';
import { registerLocalWorkflowRoutes } from './modules/local-workflow/routes.js';
import { registerLocalAgentControlRoutes } from './modules/local-agent-control/routes.js';
import { registerA05Readiness } from './modules/agent-provider/a05-readiness-routes.js';
import { registerTrustedToolRoutes } from './modules/local-agent-control/trusted-tool-routes.js';
import { registerLocalAgentRoutes } from './modules/local-agent/routes.js';
import { registerMetricPublicationRoutes } from './modules/metric-publication/routes.js';
import { registerMetricRegistryRoutes } from './modules/metric-registry/routes.js';
import { registerMetricRoutes } from './modules/metrics/routes.js';
import { registerRepaymentAnalysis } from './modules/repayment-analysis/routes.js';
import { registerGroupMetricRegistryRoutes } from './modules/group-metrics/routes.js';
import { registerJoinEtlRoutes } from './modules/join-etl/routes.js';
import { registerEtlLineageRoutes } from './modules/etl/lineage-routes.js';
import { registerChainPilotRoutes } from './modules/multi-pilot/chain-routes.js';
import { registerEtlRoutes } from './modules/etl/routes.js';
import { registerMultiPilotRoutes } from './modules/multi-pilot/routes.js';
import { registerPilotRoutes } from './modules/pilots/routes.js';
import { registerKnowledgeRoutes } from './modules/knowledge/routes.js';
import { registerDocumentRoutes } from './modules/knowledge/documents-routes.js';
import { registerProjectResearchRoutes } from './modules/knowledge/project-research-routes.js';
import { registerProjectWikiRoutes } from './modules/knowledge/project-wiki-routes.js';
import { registerProjectImpactRoutes } from './modules/knowledge/project-impact.js';
import { registerTrustedQaRoutes } from './modules/knowledge/trusted-qa-routes.js';
import { WikiPortablePort } from './modules/projects/wiki-portable-journal.js';
import { registerWikiPortableHistory } from './modules/projects/wiki-portable.js';
import { registerRelationshipRoutes } from './modules/relationships/routes.js';
import {registerAssistant} from './modules/ledger/assistant.js';
import {registerLedgerAssets} from './modules/ledger/assets.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import type { RuntimeContext } from './runtime.js';
import { AuditRepository } from './modules/audit/repository.js';
import { TaskEventRepository } from './modules/tasks/events.js';
import { ProjectRepository } from './modules/projects/repository.js';
import { ProjectBackupRepository } from './modules/projects/backup-repository.js';
import { ProjectService } from './modules/projects/service.js';
import { ProjectBackupService } from './modules/projects/backup-service.js';
import { ProjectStorage } from './modules/projects/storage.js';
import { AssetRepository } from './modules/assets/repository.js';
import { AssetStorage } from './modules/assets/storage.js';
import { AssetService } from './modules/assets/service.js';
import { AssetBackupPort } from './modules/assets/backup-port.js';
import { registerConnectorLab } from './modules/connector-lab/routes.js';
import { ConnectorLab } from './modules/connector-lab/service.js';
import { registerAssetRoutes } from './modules/assets/routes.js';
import { QualityRepository } from './modules/quality/repository.js';
import { QualityService } from './modules/quality/service.js';
import { QualityExportService } from './modules/quality/export-service.js';
import { registerQualityRoutes } from './modules/quality/routes.js';
import {registerStatsRoutes} from './modules/summary-stats/routes.js';
import {registerMonthlyAppendRoutes} from './modules/monthly-append/routes.js';
import { registerTableCompareRoutes } from './modules/table-compare/routes.js';
import { registerQuickCheckRoutes } from './modules/quality/quick-check-routes.js';
import { registerHealthRoutes } from './modules/health/routes.js';
import { registerSystemRoutes } from './modules/system/routes.js';
import { registerProjectRoutes } from './modules/projects/routes.js';
import { registerErrorHandling } from './http/error-handler.js';
import { registerSecurityHeaders } from './http/security.js';
import { registerNotFoundHandler } from './http/not-found.js';

export interface BuildAppOptions {
  /** 测试中可关闭静态站点，避免受前端构建产物影响。 */
  serveWeb?: boolean;
}

export async function buildApp(
  ctx: RuntimeContext,
  options: BuildAppOptions = {}
): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.logger,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    trustProxy: false,
    bodyLimit: 1024 * 1024,
    ajv: {
      customOptions: {
        allErrors: true,
        coerceTypes: true,
        useDefaults: true,
        removeAdditional: false,
        strict: false
      }
    }
  }) as unknown as FastifyInstance;

  registerSecurityHeaders(app);
  registerErrorHandling(app);

  app.addContentTypeParser(
    ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
    { parseAs: 'buffer', bodyLimit: 26 * 1024 * 1024 },
    (_request, body, done) => {
      done(null, body);
    }
  );

  app.addContentTypeParser(
    [
      'text/csv',
      'application/csv',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/x-csv'
    ],
    { parseAs: 'buffer', bodyLimit: 12 * 1024 * 1024 },
    (_request, body, done) => {
      done(null, body);
    }
  );

  const audit = new AuditRepository(ctx.db.db);
  const events = new TaskEventRepository(ctx.db.db);
  const storage = new ProjectStorage(ctx.paths.dataRoot);
  storage.ensureRoots();
  const projects = new ProjectRepository(ctx.db.db, events, audit);
  const backups = new ProjectBackupRepository(ctx.db.db);
  const projectService = new ProjectService(projects, events, storage);
  const assetStorage = new AssetStorage(storage.projectsRoot);
  const assetRepo = new AssetRepository(ctx.db.db);
  const assetService = new AssetService({
    repo: assetRepo,
    projects,
    storage: assetStorage,
    events,
    audit,
    db: ctx.db.db
  });
  const assetBackupPort = new AssetBackupPort(assetRepo, assetService, assetStorage, projects);
  const qualityRepo = new QualityRepository(ctx.db.db);
  const qualityService = new QualityService({
    repo: qualityRepo,
    assets: assetService,
    projects,
    events,
    audit,
    db: ctx.db.db
  });
  const qualityExportService = new QualityExportService(qualityRepo, assetService);
  const documents=registerDocumentRoutes(app,ctx.db.db,ctx.paths.dataRoot);
  const wikiPort=new WikiPortablePort(ctx.db.db,documents,storage.tmpRoot);
  const journal=wikiPort.sweep();
  if(journal.pending)ctx.logger.warn({pending:journal.pending},'Wiki portable recovery staging is pending');
  const backupService = new ProjectBackupService(
    projects,
    backups,
    storage,
    events,
    audit,
    ctx.db.db,
    'local-workspace',
    assetBackupPort,
    wikiPort
  );

  registerAssistant(app);
  registerLedgerAssets(app,assetService);
  app.post('/api/v1/studio/read/:type', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    const file=req.body;
    const type=(req.params as {type:string}).type;
    if (!Buffer.isBuffer(file)||file.length>3*1024*1024||!['csv','xlsx'].includes(type)) return reply.code(400).send({error:'请选择 3 MiB 以内的 CSV 或 XLSX'});
    const {parseCsv,xlsxSheets,readXlsxSheet}=await import('@datapilot/ingest');
    try {
      let lines:string[][], truncated:boolean;
      if(type==='xlsx'){
        const sheets=xlsxSheets(file).filter(s=>!s.hidden);
        if(sheets.length!==1)return reply.code(400).send({error:'请另存为仅有一个可见工作表的 XLSX'});
        const result=readXlsxSheet(file,sheets[0]!.name,undefined,5000);
        lines=result.rows.map(r=>r.cells);truncated=result.truncated;
      }else{
        const result=parseCsv(new TextDecoder('utf-8',{fatal:true}).decode(file),{maxRecords:5001});
        if(result.structuralError)throw Error();
        lines=result.records.map(r=>r.cells);truncated=result.truncated;
      }
      const heads=lines.shift()?.map(s=>s.trim())??[];
      if(truncated||!lines.length||lines.length>5000||!heads.length||heads.length>60||heads.some(s=>!s)||new Set(heads).size!==heads.length||lines.some(row=>row.length>heads.length))
        return reply.code(400).send({error:'需要唯一且非空的表头、1–5000 行数据、最多 60 列。请检查列数。'});
      return {heads,rows:lines.map(row=>heads.map((_,i)=>row[i]??''))};
    } catch {return reply.code(400).send({error:'无法读取，请检查 UTF-8 CSV 或 XLSX 文件格式。'})}
  });
  registerHealthRoutes(app, ctx);
  registerSystemRoutes(app, ctx);
  registerProjectRoutes(app, projectService, backupService);
  registerAssetRoutes(app, assetService);studioRoutes(app,ctx.db.db,projects,assetService);
  registerR3Store(app,ctx.db.db,projects,assetService);
  registerLearningCatalog(app,ctx.db.db);
  registerR3DataRoutes(app,ctx.db.db,projects,assetService,assetRepo,assetStorage);
  registerConnectorLab(app,new ConnectorLab({db:ctx.db.db,projects,projectService,assets:assetService,repo:assetRepo,
    storage:assetStorage,audit,bundleRoot:ctx.paths.repoRoot}));
  registerQualityRoutes(app, qualityService, qualityExportService);
  registerQuickCheckRoutes(app, assetService, qualityService, qualityRepo, projects);
  registerStatsRoutes(app,{db:ctx.db.db,assets:assetService,projects,storage:assetStorage},qualityService,qualityRepo);
  registerMonthlyAppendRoutes(app,{db:ctx.db.db,assets:assetService,projects,storage:assetStorage});
  registerTableCompareRoutes(app, assetService, projects, assetStorage, qualityService, qualityRepo);
  registerKnowledgeRoutes(app, { db: ctx.db.db, events, audit });
  const knowledge={db:ctx.db.db,assets:assetService,storage:assetStorage,projects,audit,events};
  registerProjectResearchRoutes(app,knowledge,documents);
  registerProjectWikiRoutes(app,knowledge,documents);
  registerProjectImpactRoutes(app,knowledge,documents);
  registerTrustedQaRoutes(app,knowledge,documents);
  registerTrustedToolRoutes(app,knowledge,documents);
  registerEngineeringA08Routes(app,knowledge,projectService,path.join(ctx.paths.repoRoot,'fixtures','synthetic','a08'));
  registerA08WorkflowRoutes(app,knowledge,projectService,path.join(ctx.paths.repoRoot,'fixtures','synthetic','a08'));
  registerWikiPortableHistory(app,ctx.db.db);
  registerRelationshipRoutes(app, { db: ctx.db.db, assets: assetService, projects, audit, events });
  registerPilotRoutes(app, { assets: assetService, projects });
  registerMultiPilotRoutes(app, { db: ctx.db.db, assets: assetService });
  registerChainPilotRoutes(app, { db: ctx.db.db, assets: assetService });
  registerEtlRoutes(app, { db: ctx.db.db, assets: assetService, storage: assetStorage, projects, audit, events });
  registerEtlLineageRoutes(app, ctx.db.db);
  registerJoinEtlRoutes(app, { db: ctx.db.db, assets: assetService, storage: assetStorage, projects, audit, events });
  registerMetricRoutes(app, knowledge);
  registerRepaymentAnalysis(app, knowledge);
  registerMetricRegistryRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerGroupMetricRegistryRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerMetricPublicationRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerLocalAgentRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerLocalAgentControlRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerA05Readiness(app, knowledge, ctx.paths.repoRoot, ctx.config.config.server);
  registerLocalWorkflowRoutes(app, { db: ctx.db.db, assets: assetService, projects, storage: assetStorage, audit, events });
  registerLocalTrainingRoutes(app, { db: ctx.db.db, projects, audit, events });
  registerA07Routes(app,new A07Training({...knowledge,projectService,quality:qualityService,bundleRoot:ctx.paths.repoRoot}));

  const webDist = ctx.paths.webDist;
  const webAvailable =
    options.serveWeb !== false && existsSync(path.join(webDist, 'index.html'));
  if (webAvailable) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
      cacheControl: true,
      maxAge: 0
    });
  }

  registerNotFoundHandler(app, { webAvailable });

  return app;
}

