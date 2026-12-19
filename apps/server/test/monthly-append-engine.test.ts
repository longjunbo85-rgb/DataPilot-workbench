import {describe,expect,it} from 'vitest';
import {APPEND_LIMITS,previewAppend,suggestAppend,type Source,type AppendSpec} from '../src/modules/monthly-append/engine.js';

// Independent hand-written Section 7D fixture; no databases, network, production loader or engine helper used to compute the gold.
function d(){
  const sources:Source[]=[
    {assetId:'a',versionId:'v1',headers:['单号','金额（元）'],rows:[
      {file:'jan.csv',sheet:null,physicalRow:2,cells:['J1','10']},{file:'jan.csv',sheet:null,physicalRow:3,cells:['J2','20']}]},
    {assetId:'b',versionId:'v2',headers:['金额（元）','单号'],rows:[
      {file:'feb.csv',sheet:null,physicalRow:2,cells:['20','F1']},{file:'feb.csv',sheet:null,physicalRow:4,cells:['30','F2']}]}];
  const spec:AppendSpec={fields:[{name:'单号',kind:'text',required:true},{name:'金额（元）',kind:'amount',required:true}],
    mappings:[{assetId:'a',versionId:'v1',columns:[0,1],amountUnit:'元'},{assetId:'b',versionId:'v2',columns:[1,0],amountUnit:'元'}]};
  return {sources,spec};
}
describe('P04 纵向追加：纯计算与来源守恒',()=>{
  it('完整 D 金标：换列不换值、两个 20 都保留、保留物理坐标；输入对象未改变',()=>{
    const {sources,spec}=d(),before=JSON.stringify({sources,spec});
    const result=previewAppend(sources,spec);
    expect(result.summary).toEqual({physical:4,included:4,rejected:0,excluded:0,deduplicated:0,missingAmounts:0,amountCents:'8000'});
    expect(result.rows.map(r=>[r.assetId,r.versionId,r.file,r.sheet,r.physicalRow,r.outputRow,r.values,r.amountCents])).toEqual([
      ['a','v1','jan.csv',null,2,1,['J1','10.00'],'1000'],['a','v1','jan.csv',null,3,2,['J2','20.00'],'2000'],
      ['b','v2','feb.csv',null,2,3,['F1','20.00'],'2000'],['b','v2','feb.csv',null,4,4,['F2','30.00'],'3000']]);
    expect(result.bySource.map(s=>[s.included,s.amountCents])).toEqual([[2,'3000'],[2,'5000']]);
    expect(result.rows.every(r=>r.status==='included'&&r.reason===null)).toBe(true);
    expect(JSON.stringify({sources,spec})).toBe(before);
    const reorder=previewAppend([...sources].reverse(),spec);
    expect(reorder.summary).toEqual(result.summary);
    const index=(rows:typeof result.rows)=>Object.fromEntries(rows.map(r=>[JSON.stringify([r.assetId,r.versionId,r.file,r.sheet,r.physicalRow]),r.values]));
    expect(index(reorder.rows)).toEqual(index(result.rows));expect(reorder.fingerprint).not.toBe(result.fingerprint);
  });
  it('按第一份表生成建议而非按相同列序映射，类型来自全量',()=>{
    const {sources}=d();const s=suggestAppend(sources);
    expect(s.fields).toEqual(d().spec.fields);
    expect(s.diagnostics.map(x=>[x.suggestedColumns,x.unit,x.types])).toEqual([[[0,1],'元',['普通文本','数值文本']],[[1,0],'元',['数值文本','普通文本']]]);
    sources[1]!.rows[1]!.cells[0]='?';expect(suggestAppend(sources).diagnostics[1]!.types[0]).toBe('混合文本');
  });
  it('默认不截断宽表：32 列完整保留，超过时必须显式指定投影字段',()=>{
    const {sources,spec}=d(),a=sources[0]!;
    for(let i=2;i<32;i++){a.headers.push('扩展'+i);a.rows.forEach(r=>r.cells.push('原值'+i));}
    const fit=suggestAppend(sources);
    expect(fit.fields.map(f=>f.name)).toEqual(a.headers);expect(fit.diagnostics[0]!.suggestedColumns).toEqual(Array.from({length:32},(_,i)=>i));
    a.headers[1]='未标单位的金额';expect(()=>suggestAppend(sources)).toThrow(/补充金额字段将超过 32/);
    a.headers[1]='金额（元）';a.headers.push('第33列');a.rows.forEach(r=>r.cells.push('不能静默丢弃'));
    expect(()=>suggestAppend(sources)).toThrow(/超过 32 个输出字段，未自动省略/);
    expect(suggestAppend(sources,spec.fields).diagnostics[0]!.headers.length).toBe(33);
    expect(previewAppend(sources,spec).summary).toMatchObject({physical:4,amountCents:'8000'});
  });
  it('默认不自动挑选首表多个金额候选；仍可明确选择单个计算，重复同名未被当作不同金额',()=>{
    const {sources,spec}=d(),a=sources[0]!;
    a.headers.push('退款（万元）');a.rows.forEach(r=>r.cells.push('99'));
    expect(()=>suggestAppend(sources)).toThrow(/多个带单位的金额候选/);
    expect(suggestAppend(sources,spec.fields).diagnostics[0]!.suggestedColumns).toEqual([0,1]);
    expect(previewAppend(sources,spec).summary.amountCents).toBe('8000');
    a.headers[2]='金额（元）';expect(suggestAppend(sources).diagnostics[0]!.suggestedColumns).toEqual([0,null]);
    expect(()=>previewAppend(sources,spec)).toThrow(/重名/);
  });
  it('反转首表产生不同输出列序，但每个物理来源按字段名核对的默认建议结果完全相同',()=>{
    const {sources}=d();
    function review(s:Source[]){
      const suggestions=suggestAppend(s),{fields}=suggestions;
      return previewAppend(s,{fields,mappings:suggestions.diagnostics.map(x=>({
        assetId:x.assetId,versionId:x.versionId,columns:x.suggestedColumns,amountUnit:x.unit
      }))});
    }
    const first=review(sources),reversed=review([...sources].reverse());
    const index=(p:typeof first)=>Object.fromEntries(p.rows.map(r=>[
      JSON.stringify([r.assetId,r.versionId,r.file,r.sheet,r.physicalRow]),
      Object.fromEntries(p.fields.map((f,i)=>[f.name,r.values![i]]))
    ]));
    expect(first.fields.map(f=>f.name)).toEqual(['单号','金额（元）']);
    expect(reversed.fields.map(f=>f.name)).toEqual(['金额（元）','单号']);
    expect(index(reversed)).toEqual(index(first));expect(reversed.summary).toEqual(first.summary);
  });

  it('新月份可换版本但旧模板的复核以原始表头、列序和观察类型为准',()=>{
    const {sources,spec}=d();const initial=previewAppend(sources,spec);
    spec.expectedSchemas={...initial.schemas};sources[1]!.assetId='new-month';sources[1]!.versionId='new-v';
    spec.mappings[1]!.assetId='new-month';spec.mappings[1]!.versionId='new-v';
    spec.expectedSchemas={'a':initial.schemas.a!,'new-month':initial.schemas.b!};
    expect(previewAppend(sources,spec).summary.amountCents).toBe('8000');
    sources[1]!.headers[1]='票号';
    expect(()=>previewAppend(sources,spec)).toThrow(/模板需要复核/);
    spec.reviewedDrift=true;expect(previewAppend(sources,spec).summary.amountCents).toBe('8000');
    sources[1]!.headers[0]='金额（万元）';expect(()=>previewAppend(sources,spec)).toThrow(/声明一致/);
  });
  it('缺失指纹、冒用其他项目/槽位或伪造格式的指纹不能跳过复核',()=>{
    const {sources,spec}=d(),s=previewAppend(sources,spec);spec.reviewedDrift=true;
    const examples:Record<string,string>[]=[{a:s.schemas.a!},{a:s.schemas.a!,other:s.schemas.b!},{a:s.schemas.a!,b:'not a schema'}];
    for(const bad of examples){
      spec.expectedSchemas=bad;expect(()=>previewAppend(sources,spec)).toThrow();
    }
  });
  it('非映射单元格、已排除文件、来源和选项的改变均会使预览失效；原预览可复算',()=>{
    const {sources,spec}=d();
    sources[1]!.headers.push('附注');sources[1]!.rows.forEach(r=>r.cells.push('未被选择的值'));
    spec.mappings[1]!.excludeReason='月份未核准';const before=previewAppend(sources,spec).fingerprint;
    expect(previewAppend(sources,spec).fingerprint).toBe(before);
    sources[1]!.rows[0]!.cells[2]='变化';expect(previewAppend(sources,spec).fingerprint).not.toBe(before);
    sources[1]!.rows[0]!.cells[2]='未被选择的值';sources[1]!.rows[0]!.sheet='页2';expect(previewAppend(sources,spec).fingerprint).not.toBe(before);
    sources[1]!.rows[0]!.sheet=null;spec.mappings[1]!.excludeReason='另一个理由';expect(previewAppend(sources,spec).fingerprint).not.toBe(before);
  });
  it('二月整份排除：4=2+0+2，30元，逐行保留排除理由；即使重名表头也不误纳入',()=>{
    const {sources,spec}=d();sources[1]!.headers=['单号','单号'];spec.mappings[1]!.columns=[];spec.mappings[1]!.amountUnit=null;spec.mappings[1]!.excludeReason='源表重名，待修复';
    const r=previewAppend(sources,spec);
    expect(r.summary).toEqual({physical:4,included:2,rejected:0,excluded:2,deduplicated:0,missingAmounts:0,amountCents:'3000'});
    expect(r.rows.slice(2).map(x=>[x.status,x.reason,x.physicalRow,x.values])).toEqual([['excluded','源表重名，待修复',2,null],['excluded','源表重名，待修复',4,null]]);
    expect(r.bySource[1]).toMatchObject({excluded:2,included:0,excludeReason:'源表重名，待修复',amountCents:'0'});
    sources[1]!.rows=[];expect(previewAppend(sources,spec).bySource[1]).toMatchObject({physical:0,excludeReason:'源表重名，待修复'});
  });
  it('不得无理由排除、排除全部或使用过期版本',()=>{
    const {sources,spec}=d();spec.mappings[1]!.excludeReason=' ';expect(()=>previewAppend(sources,spec)).toThrow(/原因/);
    spec.mappings[1]!.excludeReason='B';spec.mappings[0]!.excludeReason='A';expect(()=>previewAppend(sources,spec)).toThrow(/全部/);
    delete spec.mappings[0]!.excludeReason;spec.mappings[0]!.versionId='old';expect(()=>previewAppend(sources,spec)).toThrow(/版本/);
  });
  it('重复、必填缺失、映射越界或一列重复映射均阻止写入候选',()=>{
    const {sources,spec}=d();sources[1]!.headers=['Ｘ',' x '];expect(()=>previewAppend(sources,spec)).toThrow(/重名/);
    expect(suggestAppend(sources).diagnostics[1]!.suggestedColumns).toEqual([null,null]);
    sources[1]!.headers=['金额（元）','单号'];
    for(const cols of [[null,0],[0,null],[0,9],[1,1],[1]]){
      spec.mappings[1]!.columns=cols;expect(()=>previewAppend(sources,spec)).toThrow();
    }
  });
  it('可选文本缺列为 null，不会将 0001 自动变成数字或改变空格',()=>{
    const {sources,spec}=d();spec.fields.push({name:'备注',kind:'text',required:false});spec.mappings.forEach(x=>x.columns.push(null));
    sources[0]!.rows[0]!.cells[0]=' 0001 ';
    expect(previewAppend(sources,spec).rows[0]!.values).toEqual([' 0001 ','10.00',null]);
  });
  it.each(['金额','金额（美元）','金额（千元）','金额（元/万元）','金额（元）（万元）','含美元的金额（元）'])('不从客户端声明猜测单位：%s',header=>{
    const {sources,spec}=d();sources[1]!.headers[0]=header;spec.confirmedMixedUnits=true;expect(()=>previewAppend(sources,spec)).toThrow(/单位/);
  });
  it('万元转换必须确认，两套声明与实际表头一致，分精度精确转换不舍入',()=>{
    const {sources,spec}=d();sources[1]!.headers[0]='金额（万元）';
    expect(()=>previewAppend(sources,spec)).toThrow(/声明一致/);
    spec.mappings[1]!.amountUnit='万元';expect(()=>previewAppend(sources,spec)).toThrow(/明确确认/);
    spec.confirmedMixedUnits=true;sources[1]!.rows[0]!.cells[0]='0.000001';sources[1]!.rows[1]!.cells[0]='-0.000001000';
    const p=previewAppend(sources,spec);expect(p.rows.slice(2).map(x=>x.values)).toEqual([['F1','0.01'],['F2','-0.01']]);expect(p.summary.amountCents).toBe('3000');
    sources[1]!.rows[0]!.cells[0]='0.0000001';expect(previewAppend(sources,spec).rows[2]).toMatchObject({status:'rejected',outputRow:null});
    spec.fields[1]!.name='金额（万元）';expect(()=>previewAppend(sources,spec)).toThrow(/人民币元/);
  });
  it.each(['10万元','¥10','10美元','EUR 10'])('值内单位标记使全批停止：%s',value=>{
    const {sources,spec}=d();spec.confirmedMixedUnits=true;sources[1]!.rows[1]!.cells[0]=value;expect(()=>previewAppend(sources,spec)).toThrow(/币种标记/);
  });
  it('空金额不算零；坏数、指数、超精度、越界数及空文本给拒收坐标；再次出现的 0 不被去重',()=>{
    const {sources,spec}=d();
    const samples=['','0','-0','abc','1e2','1,000','1.001','90071992547409.92','0.1100','-3.45','1'];
    sources[1]!.rows=samples.map((v,i)=>({file:'feb.tsv',sheet:'SheetA',physicalRow:i+2,cells:[v,i===10?' ':'F'+i]}));
    const p=previewAppend(sources,spec);
    expect(p.summary).toEqual({physical:13,included:7,rejected:6,excluded:0,deduplicated:0,missingAmounts:1,amountCents:'2666'});
    expect(p.rows.find(r=>r.file==='feb.tsv'&&r.physicalRow===2)).toMatchObject({status:'included',values:['F0',null],amountCents:null});
    expect(p.rows.filter(r=>r.status==='rejected').map(r=>r.physicalRow)).toEqual([5,6,7,8,9,12]);
    expect(p.rows.filter(r=>r.status==='rejected').every(r=>r.reason&&r.outputRow===null&&r.values===null)).toBe(true);
  });
  it('合计准确到分且拒绝越界；中途超范围后抵消以最终精确合计计，不随行序变化',()=>{
    const {sources,spec}=d();sources[0]!.rows[0]!.cells[1]='90071992547409.91';
    expect(()=>previewAppend(sources,spec)).toThrow(/合计金额/);
    sources[1]!.rows[1]!.cells[0]='-40.00';expect(previewAppend(sources,spec).summary.amountCents).toBe('9007199254740991');
  });
  it('重复资产、重复版本、重复物理坐标、路径泄漏或行宽不完整时中止',()=>{
    const checks:((s:Source[])=>void)[]=[
      s=>{s[1]!.assetId='a';},s=>{s[1]!.versionId='v1';},s=>{s[1]!.rows[1]!.physicalRow=2;},
      s=>{s[1]!.rows[1]!.file='C:\\temp\\x.csv';},s=>{s[0]!.rows[0]!.cells.pop();}];
    for(const alter of checks){const {sources,spec}=d();alter(sources);expect(()=>previewAppend(sources,spec)).toThrow();}
  });
  it('稳定来源标识包括表页；跨表页相同行号不是重复',()=>{
    const {sources,spec}=d();sources[0]!.rows[1]!.physicalRow=2;sources[0]!.rows[1]!.sheet='次页';
    expect(previewAppend(sources,spec).summary.included).toBe(4);
  });
  it('行上限边界：精确 10000 行可以对账，单份 5001 或合计 10001 不允许抽样',()=>{
    const {sources,spec}=d();
    for(const s of sources)s.rows=Array.from({length:5000},(_,i)=>({file:'x.csv',sheet:null,physicalRow:i+2,cells:s.assetId==='a'?['a','1']:['2','b']}));
    expect(previewAppend(sources,spec).summary).toMatchObject({physical:10000,included:10000,amountCents:'1500000'});
    sources.push({assetId:'c',versionId:'v3',headers:['x'],rows:[{file:'c.csv',sheet:null,physicalRow:2,cells:['x']}]});
    expect(()=>suggestAppend(sources)).toThrow(/10000/);sources.pop();sources[0]!.rows.push({...sources[0]!.rows[0]!,physicalRow:6000});
    expect(()=>suggestAppend(sources)).toThrow(/5000/);
  });
  it('披露的字节、表数和列数上限均 fail closed',()=>{
    const {sources}=d();sources[0]!.rows[0]!.cells[0]='中'.repeat(Math.ceil(APPEND_LIMITS.maxBytes/3));expect(()=>suggestAppend(sources)).toThrow(/4 MiB/);
    expect(()=>suggestAppend([sources[0]!])).toThrow(/2 至 8/);expect(()=>suggestAppend(Array(9).fill(sources[0]!))).toThrow(/2 至 8/);
    const {sources:s,spec}=d();s[0]!.headers=Array(65).fill('x');expect(()=>suggestAppend(s)).toThrow(/64/);
    spec.fields=Array(33).fill(spec.fields[0]);expect(()=>previewAppend(d().sources,spec)).toThrow(/32/);
  });
});
