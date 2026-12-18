import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--web-only')) {
  throw new Error('用法：node scripts/make-studio.mjs [--web-only]');
}
const webOnly = args[0] === '--web-only';
const read = file => readFileSync(file, 'utf8');
const web = 'apps/web/studio/';
const inline = file => read(web + file).replace(/^export /gm, '');
const transpile = file => ts.transpileModule(read(file), {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext }
}).outputText.replace(/^export /gm, '');
const source = [
  transpile('packages/contracts/src/ledger.ts'), transpile('packages/ingest/src/csv.ts'),
  inline('bundle.mjs'), inline('session.mjs'), inline('view.js')
].join('\n');
const base = read(web + 'index.html').replace('/*STYLE*/', () => read(web + 'style.css'));

// Only the explicit standalone command may touch delivery. Keep the legacy path,
// but never replace a previous handoff. Re-exporting identical bytes is a no-op.
if (!webOnly) {
  const dest = 'delivery/DataPilot.html';
  const html = Buffer.from(base.replace('/*CODE*/', () => source));
  mkdirSync('delivery', { recursive: true });
  try {
    writeFileSync(dest, html, { flag: 'wx' });
    console.log(dest, html.length, 'bytes');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const old = lstatSync(dest);
    if (!old.isFile() || old.size !== html.length || !readFileSync(dest).equals(html)) {
      throw new Error('已有不同的 delivery/DataPilot.html，未覆盖。请在新的源码副本中导出。');
    }
    console.log(dest, 'unchanged');
  }
}

mkdirSync('apps/web/public', { recursive: true });
writeFileSync('apps/web/public/ledger.html', base.replace(
  '<script type="module">/*CODE*/</script>', '<script type="module" src="/ledger.js"></script>'
));
writeFileSync('apps/web/public/ledger.js', source);
