import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
export function verificationRoot(label) {
  const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  if (realpathSync(process.cwd()) !== root) throw Error('请在 datapilot 根目录运行验证');
  let base = root;
  for (const dir of ['evidence','codex','checks']) {
    base = path.join(base, dir);
    mkdirSync(base,{recursive:true});
    if (realpathSync(base) !== base) throw Error('验证目录不能指向其他目录');
  }
  const out = mkdtempSync(path.join(base,label+'-'+Date.now()+'-'));
  console.log('Verification directory:',out);
  return out;
}
