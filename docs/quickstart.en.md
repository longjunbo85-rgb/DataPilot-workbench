# Quick start
[Home](../README.en.md) · [中文](quickstart.md) · [Three examples](examples.en.md)

Unpack in a fresh directory, with Node.js 24.x and npm. The verified Windows host used Node 24.16.0 and npm 11.13.0. A matching prepopulated lockfile cache is required for offline installation. This package does not include a cache.

```powershell
npm.cmd ci --offline --ignore-scripts --no-audit --no-fund
npm.cmd run build
npm.cmd run typecheck
npm.cmd test
```

Use a fresh working copy and ensure you have not inherited DataPilot settings or model credentials. Start on loopback in a separately named synthetic-data directory, which creates a local SQLite file:

```powershell
$env:DATAPILOT_DATA_ROOT = Join-Path (Get-Location) ('release-preview-data/' + [guid]::NewGuid())
$env:DATAPILOT_DB_FILE = Join-Path $env:DATAPILOT_DATA_ROOT 'db/datapilot.db'
$env:DATAPILOT_HOST = '127.0.0.1'
$env:DATAPILOT_PORT = '8787'
$env:DATAPILOT_ALLOW_NON_LOOPBACK = 'false'
npm.cmd start
```

Open http://127.0.0.1:8787/. If the port is in use, choose a different free port. Stop with Ctrl+C; nothing must be deleted. The same product entry was tested with synthetic in-memory SQLite in this stage; this does not imply a clean-machine install, external services, or production acceptance.

The build has no release-package step. Explicitly running `npm.cmd run export:studio` in a fresh copy creates the separate lab HTML. Do not treat it or a bundled Windows installer as cleared for redistribution. On systems where npm is exposed as `npm` instead of `npm.cmd`, use that executable; other operating systems were not independently verified here.