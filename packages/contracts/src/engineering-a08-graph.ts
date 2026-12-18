/** Ordered gates, NOT joins. No node identifiers, URLs, formulas or task types supplied by the caller. */
export type A08Link={from:number;to:number};
export type A08Graph={
  policy:'a08-prerequisites-v1';links:A08Link[];layers:number[][];order:number[];
};
export type A08TopologyCheck={graph:A08Graph;error:null}|{graph:null;error:string};

export function inspectA08Links(members:number[],raw:unknown):A08TopologyCheck {
  const fail=(error:string)=>({graph:null,error} as const);
  if(!Array.isArray(members)||members.length<2||members.length>6||new Set(members).size!==members.length||
      members.some(n=>!Number.isSafeInteger(n)||n<1||n>6))return fail('请至少选择两个不同的合成组。');
  if(!Array.isArray(raw)||!raw.length||raw.length>15)return fail('请选择上游、下游并添加一条连线，最多 15 条。');
  const links:A08Link[]=[];
  for(const edge of raw){
    if(!edge||typeof edge!=='object'||Array.isArray(edge)||Object.keys(edge).sort().join(',')!=='from,to'||
        !members.includes(edge.from)||!members.includes(edge.to))return fail('连线两端必须是本次选择的组。');
    const {from,to}=edge as A08Link;
    if(from===to)return fail('一个组不能连接到自己。');
    if(links.some(x=>x.from===from&&x.to===to))return fail('这条连线已存在。');
    links.push({from,to});
  }
  links.sort((a,b)=>a.from-b.from||a.to-b.to);
  const layers:number[][]=[],order:number[]=[];
  while(order.length<members.length){
    const row=members.filter(g=>!order.includes(g)&&links.every(x=>x.to!==g||order.includes(x.from))).sort((a,b)=>a-b);
    if(!row.length)return fail('这条连线会形成循环，已拦截。请先移除相反方向的依赖。');
    layers.push(row);order.push(...row);
  }
  return {graph:{policy:'a08-prerequisites-v1',links,layers,order},error:null};
}

export function upstreamA08(graph:A08Graph,group:number):number[]{
  return graph.links.filter(e=>e.to===group).map(e=>e.from);
}
