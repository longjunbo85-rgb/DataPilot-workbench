import { spawn } from 'node:child_process';
import {verificationRoot} from './check-root.mjs';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = process.cwd();
const serverEntry = path.join(root, 'apps', 'server', 'dist', 'index.js');
const verifyRoot = verificationRoot('startup');

if (!existsSync(serverEntry)) {
  console.error('[verify-startup] 未找到后端构建产物，请先执行 npm run build:server');
  process.exit(2);
}

mkdirSync(path.join(verifyRoot, 'tests'), { recursive: true });
mkdirSync(verifyRoot, { recursive: true });

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForReady(child, stderrRef, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`启动超时（${timeoutMs} ms）：${stderrRef.value}`));
    }, timeoutMs);

    const onMessage = (message) => {
      if (message && message.type === 'ready') {
        cleanup();
        resolve(message);
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`服务在就绪前退出（code=${code}）：${stderrRef.value}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
    };

    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve({ code: child.exitCode, signal: null, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, signal: 'timeout', timedOut: true });
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false });
    });
  });
}

function readDatabaseProof(dataRoot) {
  const dbFile = path.join(dataRoot, 'db', 'datapilot.db');
  if (!existsSync(dbFile)) {
    return { ok: false, detail: '数据库文件不存在', dbFile };
  }
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const versionRow = db.prepare('PRAGMA user_version').get();
    const projectRow = db.prepare('SELECT COUNT(*) AS count FROM projects').get();
    const migrationRow = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get();
    return {
      ok: versionRow.user_version === 23 && projectRow.count === 0 && migrationRow.count === 23,
      dbFile,
      userVersion: versionRow.user_version,
      projects: projectRow.count,
      migrations: migrationRow.count
    };
  } finally {
    db.close();
  }
}

async function runCleanStart(iteration) {
  const dataRoot = path.join(verifyRoot, `clean-${iteration}`);

  mkdirSync(dataRoot, { recursive: true });

  const port = await findFreePort();
  const startedAt = Date.now();
  const stderrRef = { value: '' };
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATAPILOT_HOST: '127.0.0.1',
      DATAPILOT_PORT: String(port),
      DATAPILOT_DATA_ROOT: dataRoot,
      DATAPILOT_LOG_LEVEL: 'warn',
      DATAPILOT_LOG_TO_FILE: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  child.stderr.on('data', (chunk) => {
    stderrRef.value += chunk.toString('utf8');
  });

  try {
    const ready = await waitForReady(child, stderrRef, 15000);
    const healthResponse = await fetch(`http://127.0.0.1:${ready.port}/api/v1/health`);
    const healthBody = await healthResponse.json();
    const projectsResponse = await fetch(`http://127.0.0.1:${ready.port}/api/v1/projects`);
    const projectsBody = await projectsResponse.json();

    child.send({ type: 'shutdown' });
    const exit = await waitForExit(child, 8000);
    const dbProof = readDatabaseProof(dataRoot);

    const health = healthBody?.data;
    const ok =
      healthResponse.status === 200 &&
      health?.status === 'ok' &&
      health?.checks?.database?.schemaVersion === 23 &&
      health?.checks?.database?.journalMode === 'wal' &&
      projectsResponse.status === 200 &&
      Array.isArray(projectsBody?.data?.items) &&
      projectsBody.data.items.length === 0 &&
      exit.code === 0 &&
      dbProof.ok;

    return {
      iteration,
      ok,
      port: ready.port,
      durationMs: Date.now() - startedAt,
      exitCode: exit.code,
      healthStatus: health?.status ?? null,
      schemaVersion: health?.checks?.database?.schemaVersion ?? null,
      journalMode: health?.checks?.database?.journalMode ?? null,
      projects: projectsBody?.data?.items?.length ?? null,
      startupMigrations: ready.schemaVersion ?? null,
      database: dbProof,
      stderr: stderrRef.value.trim(),
      dataRoot
    };
  } catch (error) {
    child.kill();
    return {
      iteration,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      stderr: stderrRef.value.trim(),
      dataRoot
    };
  }
}

async function runBadConfig(name, content, expectedPath) {
  const configDir = path.join(verifyRoot, 'bad-config', name);

  mkdirSync(configDir, { recursive: true });
  const configFile = path.join(configDir, 'datapilot.json');
  writeFileSync(configFile, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');

  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATAPILOT_CONFIG: configFile,
      DATAPILOT_DATA_ROOT: path.join(configDir, 'data'),
      DATAPILOT_LOG_LEVEL: 'warn',
      DATAPILOT_LOG_TO_FILE: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const exit = await waitForExit(child, 15000);

  const payloadLine = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith('{"level":"fatal"'));

  let payload = null;
  if (payloadLine) {
    try {
      payload = JSON.parse(payloadLine);
    } catch {
      payload = null;
    }
  }

  const ok =
    exit.code === 2 &&
    payload?.code === 'CONFIG_INVALID' &&
    payload?.path === expectedPath &&
    stderr.includes(configFile);

  return {
    name,
    ok,
    exitCode: exit.code,
    errorCode: payload?.code ?? null,
    fieldPath: payload?.path ?? null,
    expectedPath,
    configFile,
    message: payload?.message ?? null,
    stderr: stderr.trim()
  };
}

const cleanRuns = [];
for (let iteration = 1; iteration <= 3; iteration += 1) {
  const result = await runCleanStart(iteration);
  cleanRuns.push(result);
  console.log(
    `[verify-startup] clean start ${iteration}/3: ${result.ok ? 'PASS' : 'FAIL'}` +
      (result.port ? ` port=${result.port} schema=v${result.schemaVersion} journal=${result.journalMode}` : '') +
      (result.error ? ` error=${result.error}` : '')
  );
}

const badConfigRuns = [];
badConfigRuns.push(
  await runBadConfig('invalid-port', { server: { host: '127.0.0.1', port: 'not-a-port' } }, 'server.port')
);
badConfigRuns.push(
  await runBadConfig('non-loopback', { server: { host: '0.0.0.0' } }, 'server.host')
);
badConfigRuns.push(await runBadConfig('broken-json', '{"server": {', '$'));

for (const result of badConfigRuns) {
  console.log(
    `[verify-startup] bad config ${result.name}: ${result.ok ? 'PASS' : 'FAIL'}` +
      ` exit=${result.exitCode} code=${result.errorCode} field=${result.fieldPath}`
  );
}

const cleanPassed = cleanRuns.filter((run) => run.ok).length;
const badPassed = badConfigRuns.filter((run) => run.ok).length;
const passed = cleanPassed === 3 && badPassed === badConfigRuns.length;

const report = {
  stage: 'T0',
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  cleanStart: {
    required: 3,
    passed: cleanPassed,
    runs: cleanRuns
  },
  badConfig: {
    required: badConfigRuns.length,
    passed: badPassed,
    runs: badConfigRuns
  },
  result: passed ? 'passed' : 'failed'
};

const reportFile = path.join(verifyRoot, 'tests', 'startup-verification.json');
writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  `[verify-startup] result=${report.result} cleanStart=${cleanPassed}/3 badConfig=${badPassed}/${badConfigRuns.length}`
);
console.log(`[verify-startup] report=${reportFile}`);

if (!passed) {
  process.exitCode = 1;
}
