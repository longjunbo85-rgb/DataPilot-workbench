import {describe,expect,it} from 'vitest';
import {COMPARE_CATEGORIES, type CompareRow} from '@datapilot/contracts';
import {compareRows} from '../src/modules/table-compare/engine.js';
const sheet=(file:string,keys:CompareRow['key'][],values:CompareRow['values'][number][]=[]):CompareRow[]=>keys.map((key,i)=>({
  file,sheet:'名单',row:i+2,record:i+1,key,values:values.length?[values[i]!]:[]
}));
const L=sheet('报名.csv',['001','002','003','004','004',null,'1'],['理','文','工','理','文','工','理']);
const R=sheet('签到.csv',['001','002','004','005','','1'],['理','工','理','文','工','理']);
const categoryLists=(got:ReturnType<typeof compareRows>,side:'left'|'right')=>Object.fromEntries(
  COMPARE_CATEGORIES.map(c=>[c,got.groups.filter(g=>g.category===c).flatMap(g=>g[side].map(r=>r.row)).sort((a,b)=>a-b)])
);
describe('P03 exact two-table engine',()=>{
  it('C must preserve both sides per physical row, kinds and separate ID counts',()=>{
    const r=compareRows(L,R,false);
    expect(categoryLists(r,'left')).toEqual({equal:[2,8],different:[3],only_left:[4],only_right:[],conflict:[5,6],missing_key:[7],invalid_key:[]});
    expect(categoryLists(r,'right')).toEqual({equal:[2,7],different:[3],only_left:[],only_right:[5],conflict:[4],missing_key:[6],invalid_key:[]});
    expect(r.summary.physical).toEqual({left:7,right:6});
    expect(r.summary.uniqueOriginalNonblankKeys).toEqual({left:5,right:5});
    expect(r.summary.joinedPairs).toEqual({equal:2,different:1});
    expect(r.groups.filter(g=>g.category==='equal').map(g=>g.left[0]!.key)).toEqual(['001','1']);
    expect(r.groups.find(g=>g.category==='different')?.changedFields).toEqual([0]);
  });
  it('switches left/right categories but never unblocks duplicate keys',()=>{
    const r=compareRows(R,L,false);
    expect(r.groups.find(g=>g.category==='only_right')?.right[0]?.key).toBe('003');
    expect(r.groups.find(g=>g.category==='only_left')?.left[0]?.key).toBe('005');
    expect(r.groups.find(g=>g.category==='conflict')?.reasons).toEqual(['duplicate_right']);
    const both=compareRows(sheet('L',['X','X']),sheet('R',['X','X']),false);
    expect(both.summary.counts.conflict).toEqual({left:2,right:2});
    expect(both.summary.joinedPairs).toEqual({equal:0,different:0});
  });
  it('trim is opt in, and a collision on one side quarantines both sides',()=>{
    const l=sheet('L',[' X','X',' Y ',' ','001','1']);
    const r=sheet('R',['X','Y','001','1']);
    expect(categoryLists(compareRows(l,r,false),'left').only_left).toEqual([2,4,5]);
    const t=compareRows(l,r,true);
    expect(categoryLists(t,'left').conflict).toEqual([2,3]);
    expect(categoryLists(t,'right').conflict).toEqual([2]);
    expect(categoryLists(t,'left').equal).toEqual([4,6,7]);
    expect(categoryLists(t,'left').missing_key).toEqual([5]);
    expect(t.groups.find(g=>g.category==='conflict')?.reasons).toEqual(['duplicate_left','trim_collision_left']);
    expect(t.groups.find(g=>g.category==='conflict')?.left[0]?.key).toBe(' X');
  });
  it('no coercion for keys, amount, date, formula or blank; raw values only in selected fields',()=>{
    const l=sheet('L',['A',1,false,null,'T','D','F'],['原','真','真','空','01.20','2026-01-02','=2+2']);
    const r=sheet('R',['a','1','false','','T','D','F'],['原','真','真','空',1.2,'2026/01/02','2+2']);
    const t=compareRows(l,r,true);
    expect(t.summary.counts.invalid_key).toEqual({left:2,right:0});
    expect(t.summary.counts.missing_key).toEqual({left:1,right:1});
    expect(t.summary.counts.different).toEqual({left:3,right:3});
    expect(t.groups.filter(g=>g.category==='different').map(g=>[g.left[0]!.values[0],g.right[0]!.values[0]])).toEqual([
      ['01.20',1.2],['2026-01-02','2026/01/02'],['=2+2','2+2']
    ]);
  });
  it('fails malformed record, inconsistent mappings, and repeated logical record',()=>{
    const l=sheet('L',['A','B']),r=sheet('R',['A'],['值']);
    expect(()=>compareRows(l,r,false)).toThrow(/field mappings/);
    expect(()=>compareRows([...l,l[0]!],[],false)).toThrow(/row/);
  });
  it('1024 independent nested-scan synthetic cases compare per-row categories and count conservation',()=>{
    const keys=[null,'',0,'  ','A',' A','A ','a','001','1','__proto__'];
    const values=['x','y',null,'',false,'=Q1'];
    let seed=734883, cases=0;
    function n(max:number){ seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed%max; }
    function oracle(ref:CompareRow, own:CompareRow[], other:CompareRow[], side:'left'|'right', trim:boolean){
      const k=ref.key;if(k===null||k==='')return 'missing_key';if(typeof k!=='string')return 'invalid_key';
      const v=trim?k.trim():k;if(!v)return 'missing_key';
      const same=(x:CompareRow)=>typeof x.key==='string'&&(trim?x.key.trim():x.key)===v;
      const m=other.filter(same);
      if(own.filter(same).length>1||m.length>1)return 'conflict';
      if(!m.length)return 'only_'+side;
      return ref.values[0]===m[0]!.values[0]?'equal':'different';
    }
    for(let i=0;i<512;i++){
      const random=(file:string)=>{const count=n(9);return sheet(file,Array.from({length:count},()=>keys[n(keys.length)]!),Array.from({length:count},()=>values[n(values.length)]!))};
      const l=random('L'),r=random('R');
      for(const trim of [true,false]){
        const got=compareRows(l,r,trim);
        for(const [side,own,other] of [['left',l,r],['right',r,l]] as const){
          const by=categoryLists(got,side);
          for(const c of COMPARE_CATEGORIES)expect(by[c]).toEqual(own.filter(x=>oracle(x,own,other,side,trim)===c).map(x=>x.row));
          expect(Object.values(by).flat().sort((a,b)=>a-b)).toEqual(own.map(x=>x.row));
        }
        cases++;
      }
    }
    expect(cases).toBe(1024);
  });
});
