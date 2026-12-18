import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { A05ReadinessView, A05ReadinessFixture } from '@datapilot/contracts';
import { A05_FIXTURE_FILES, A05_FIXTURE_MAX_BYTES, inspectA05Fixture } from './a05-preflight.js';

function inPlace(root: string, child: string, directory: boolean) {
  const item = lstatSync(child);
  const relative = path.relative(root,child);
  if (!relative || relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative) ||
      item.isSymbolicLink() || item.isDirectory() !== directory || (!directory && !item.isFile()) ||
      path.relative(child,realpathSync.native(child)) !== '') throw Error('built-in A03 path unavailable');
  return item;
}
function exactFile(root: string, name: string) {
  const before = inPlace(root,name,false);
  if (before.size < 1 || before.size > A05_FIXTURE_MAX_BYTES) throw Error('built-in A03 file size unavailable');
  const fd = openSync(name,'r');
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw Error('built-in A03 file changed');
    }
    const content = Buffer.alloc(before.size+1);
    let n = 0;
    while (n < content.length) {
      const read = readSync(fd,content,n,content.length-n,n);
      if (!read) break;
      n += read;
    }
    const after = inPlace(root,name,false);
    if (n !== before.size || after.dev !== opened.dev || after.ino !== opened.ino ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw Error('built-in A03 bytes changed');
    return content.subarray(0,n);
  } finally {closeSync(fd);}
}

/** Private bytes for the fixed A03 only. The HTTP preview never returns rows. */
export function checkedA03(bundleRoot: string) {
  try {
    const root = realpathSync.native(bundleRoot);
    let base = root;
    for (const name of ['fixtures','synthetic','a05']) {
      base = path.join(base,name);
      inPlace(root,base,true);
    }
    const originals = {
      subjects: exactFile(root,path.join(base,A05_FIXTURE_FILES.subjects)),
      contracts: exactFile(root,path.join(base,A05_FIXTURE_FILES.contracts)),
      receipts: exactFile(root,path.join(base,A05_FIXTURE_FILES.receipts))
    };
    const anonymous=inspectA05Fixture(originals);
    if (!anonymous) return {state:'mismatch'} as const;
    return {state:'verified',originals,anonymous} as const;
  } catch {
    // Do not disclose absolute paths, original names or OS errors to the UI.
    return {state:'unavailable'} as const;
  }
}

function fixtureFromBundle(bundleRoot: string): A05ReadinessFixture {
  const f=checkedA03(bundleRoot);
  return f.state==='verified'?{caseId:'A03',state:f.state,anonymous:f.anonymous}:
    {caseId:'A03',state:f.state,anonymous:null};
}

/** Only inspect the built-in designated test resources. Never read project
 * assets, authorizations, old keys, data rows, real model settings or external
 * addresses. Fixture verification is not a dispatch approval. */
export function readA05Readiness(bundleRoot: string, projectId: string): A05ReadinessView {
  return {
    projectId,scope:'built-in-fixture',status:'blocked',evidence:'offline-preflight',
    provider:'disabled',approval:'not-requested',quote:'not-configured',canDispatch:false,realCalls:0,
    fixture:fixtureFromBundle(bundleRoot)
  };
}
