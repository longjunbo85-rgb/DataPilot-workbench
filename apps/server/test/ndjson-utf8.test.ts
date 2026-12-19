import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RowStoreWriter, iterateRowStore, iterateRowStoreChunks, readRowPage } from '../src/modules/assets/ndjson.js';
import type { NormalizedRowRecord } from '../src/modules/assets/ndjson.js';

it('在分页、同步及异步的 UTF-8 字节边界保持中文字段原样', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'datapilot-rowstore-'));
  const file = path.join(folder, 'rows.ndjson');
  const base: NormalizedRowRecord = {n:1,p:0,s:2,r:{memo:''}};
  const head = Buffer.byteLength(JSON.stringify(base).split('""')[0]!) + 1;
  const partial = 'a'.repeat(256*1024-1-head)+'清';
  const memo = partial + 'b'.repeat(1024*1024-1-head-Buffer.byteLength(partial))+'源';
  const first = {...base,r:{memo}};
  const next = {n:2,p:0,s:3,r:{memo:'正常中文🙂'}};
  try {
    const writer = new RowStoreWriter(file, 1);
    writer.write(first);
    writer.write(next);
    const index = writer.finish();
    expect(readRowPage(file,index,0,1)).toEqual({items:[first],hasMore:true});
    expect(readRowPage(file,index,1,1)).toEqual({items:[next],hasMore:false});
    const sync: NormalizedRowRecord[] = [];
    expect(iterateRowStore(file,r=>sync.push(r))).toBe(2);
    expect(sync).toEqual([first,next]);
    const async: NormalizedRowRecord[] = [];
    for await (const rows of iterateRowStoreChunks(file,256*1024)) async.push(...rows);
    expect(async).toEqual([first,next]);
  } finally { unlinkSync(file); rmdirSync(folder); }
});
