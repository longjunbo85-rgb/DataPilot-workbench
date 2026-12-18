// Only synthetic exercises are saved automatically. Imported data stays in memory.
export function exercise() {
  return {subjects:['科研组 X','科研组 Y'],month:6,unit:'元',decision:'合成实训 · 资助合同与到账均为元',
    contracts:[
     {id:'S01',owner:'科研组 X',amount:'80',date:'2026-06-01'},
     {id:'S02',owner:'科研组 X',amount:'120',date:'2026-06-08'},
     {id:'S03',owner:'科研组 Y',amount:'55',date:'2026-06-02'}],
    payments:[
     {id:'T01',contract:'S01',amount:'15',date:'2026-06-05'},
     {id:'T02',contract:'S01',amount:'25',date:'2026-06-09'},
     {id:'T03',contract:'S03',amount:'5',date:'2026-06-03'}]};
}
export function createSession(input, mode='demo'){
  return {input,mode,fixed:false,revision:1,history:[],pending:null,selection:input.subjects[0],origins:[],step:'ready'};
}
export function advance(state,input,fixed,label) {
  const next=structuredClone(input);
  if(JSON.stringify(next)===JSON.stringify(state.input)&&fixed===state.fixed)return false;
  state.history.unshift({revision:state.revision,period:state.input.month,fixed:state.fixed,reason:label});
  state.history=state.history.slice(0,20);
  state.revision++;
  state.input=next;
  state.fixed=fixed;
  state.pending=null;
  state.step='ready';
  return true;
}
export function saveSession(storage,s) {
  if(!['demo','learn'].includes(s.mode))return;
  storage.setItem('dp-ledger-1:'+s.mode,JSON.stringify(s));
}
export function resume(storage,mode,validate) {
  const raw=storage.getItem('dp-ledger-1:'+mode);
  if(!raw)return null;
  const s=JSON.parse(raw);
  validate(s.input);
  if(s.mode!==mode||!Array.isArray(s.history)||!Number.isInteger(s.revision)||typeof s.fixed!=='boolean')throw Error('存档格式不完整');
  // Rebuild derived values; never trust a prior success flag.
  if(s.step==='running')s.step='interrupted';
  return s;
}
export function splitPayment(d) {
  const i=d.payments.findIndex(p=>p.id==='P02'&&p.amount==='30');
  if(i<0)throw Error('没有可拆分的 P02');
  const p=d.payments[i];
  d.payments.splice(i,1,{...p,id:'P02a',amount:'10'},{...p,id:'P02b',amount:'20'});
}
export function lineage(input,contribution,origins) {
  const c=input.contracts.findIndex(x=>x.id===contribution.id);
  function source(index,row){
    const file=origins[index];
    return (file?.name||['主体表','合同表','流水表'][index])+' · '+(file?.lines?.[row]??('第 '+(row+2)+' 行'));
  }
  return {contract:source(1,c),subject:source(0,input.subjects.indexOf(contribution.owner)),receipts:contribution.receipts.map(id=>{
    const i=input.payments.findIndex(p=>p.id===id);
    return {id,source:source(2,i),payment:input.payments[i]};
  })};
}
