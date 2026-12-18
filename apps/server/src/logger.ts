import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import pino, { type Logger } from 'pino';
import type { AppConfig } from './config.js';

export interface LoggerHandle {
  logger: Logger;
  logFile: string | null;
  close(): Promise<void>;
}

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * 日志同时写入 stdout 与运行目录 logs/server-YYYYMMDD.log（可配置关闭）。
 * 敏感字段在序列化前脱敏，不进入日志文件。
 */
export function createLogger(config: AppConfig, logDir: string): LoggerHandle {
  let fileStream: WriteStream | null = null;
  let logFile: string | null = null;

  const streamLevel = config.logging.level === 'silent' ? 'fatal' : config.logging.level;
  const streams: pino.StreamEntry[] = [{ level: streamLevel, stream: process.stdout }];

  if (config.logging.toFile) {
    mkdirSync(logDir, { recursive: true });
    logFile = path.join(logDir, `server-${todayStamp()}.log`);
    fileStream = createWriteStream(logFile, { flags: 'a' });
    streams.push({ level: streamLevel, stream: fileStream });
  }

  const logger = pino(
    {
      level: config.logging.level,
      base: { app: 'datapilot-server', stage: 'T0' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          '*.password',
          '*.secret',
          '*.apiKey',
          '*.token',
          '*.credential'
        ],
        censor: '[redacted]'
      }
    },
    pino.multistream(streams)
  );

  return {
    logger,
    logFile,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        logger.flush(() => resolve());
      });
      if (fileStream !== null) {
        const stream = fileStream;
        await new Promise<void>((resolve) => {
          stream.end(() => resolve());
        });
      }
    }
  };
}
