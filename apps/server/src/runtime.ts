import type { Logger } from 'pino';
import type { StageId } from '@datapilot/contracts';
import type { LoadedConfig } from './config.js';
import type { DatabaseHandle } from './db/connection.js';
import type { PathLayout } from './paths.js';

/** 服务运行期依赖集合；由启动入口构建，测试可注入临时目录。 */
export interface RuntimeContext {
  config: LoadedConfig;
  db: DatabaseHandle;
  paths: PathLayout;
  logger: Logger;
  startedAt: string;
  version: string;
  stage: StageId;
  contractVersion: string;
}
