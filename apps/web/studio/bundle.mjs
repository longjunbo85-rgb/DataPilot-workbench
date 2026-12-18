export async function digest(data){
  const bytes=new TextEncoder().encode(JSON.stringify(data));
  const result=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(result),n=>n.toString(16).padStart(2,'0')).join('');
}
export async function pack(s,trial,review){
  const content={format:'DataPilot.ledger/1',generated:new Date().toISOString(),input:s.input,
    revision:s.revision,origins:s.origins,fixed:s.fixed,history:s.history,
    algorithm:trial.sql?'SQLite':'浏览器本地关联',query:trial.sql??null,params:trial.params??null,
    candidate:trial.rows,expected:review.expected,diffs:review.diffs,excluded:review.excluded,
    contributions:review.contributions,status:review.passed?'核对通过':'诊断 · 存在差异'};
  return {content,sha256:await digest(content)};
}
export async function unpack(pkg,validate,compute){
  const x=pkg?.content;
  if(x?.format!=='DataPilot.ledger/1'||typeof x.fixed!=='boolean'||!Array.isArray(x.origins)||
    !Array.isArray(x.history)||await digest(x)!==pkg.sha256)throw Error('文件格式或 SHA-256 校验失败');
  validate(x.input);
  const rows=compute(x.input,x.fixed);
  if(rows.length!==x.candidate.length||rows.some((r,i)=>['owner','count','amount','paid'].some(k=>r[k]!==x.candidate[i][k])))throw Error('当前重算结果与原始候选不一致');
  return x;
}
