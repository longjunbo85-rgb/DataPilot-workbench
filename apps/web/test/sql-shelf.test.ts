import { describe, expect, it } from 'vitest';
import { readShelf, writeShelf } from '../src/pages/sqlShelf';
function fake() {
  const data = new Map<string,string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string,v: string) => { data.set(k,v); } };
}
describe('SQL 本地查询草稿', () => {
  it('用项目、资产共同隔离；同名草稿更新且只保存 SQL', () => {
    const s = fake();
    const q = 'SELECT * FROM input WHERE col_id = ?';
    expect(writeShelf(s, 'P', 'A', 'drafts', 'SELECT * FROM input', '草稿')).toBe(true);
    expect(writeShelf(s, 'P', 'A', 'drafts', q, '草稿')).toBe(true);
    expect(readShelf(s,'P','A').drafts.map(x => x.sql)).toEqual([q]);
    expect(readShelf(s,'P','B').drafts).toEqual([]);
    expect(readShelf(s,'Q','A').drafts).toEqual([]);
    expect([...s.data.values()][0]).not.toContain('params');
  });
  it('限制批量增长；拒绝非法条目并安全处理读写失败', () => {
    const s = fake();
    for(let i=0;i<20;i++) expect(writeShelf(s,'P','A','recent','SELECT * FROM input LIMIT '+(i+1))).toBe(true);
    expect(readShelf(s,'P','A').recent).toHaveLength(12);
    expect(readShelf(s,'P','A').recent[0]?.sql).toMatch(/LIMIT 20$/);
    expect(writeShelf(s,'P','A','drafts','x'.repeat(4097),'测试')).toBe(false);
    const failed = {getItem:()=>{throw Error();},setItem:()=>{throw Error();}};
    expect(readShelf(failed,'P','A').drafts).toEqual([]);
    expect(writeShelf(failed,'P','A','drafts','SELECT * FROM input','测试')).toBe(false);
  });
});
