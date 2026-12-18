import {COMPARE_CATEGORIES, type CompareCategory, type CompareGroup, type CompareRow, type CompareSummary} from '@datapilot/contracts';

const isScalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

/** Caller has already checked ownership, coverage, versions, limits and physical provenance. */
export function compareRows(left: readonly CompareRow[], right: readonly CompareRow[], trim: boolean) {
  if (typeof trim !== 'boolean') throw new TypeError('Invalid match options');
  const groups: CompareGroup[] = [];
  const add = (category:CompareCategory, left:CompareRow[], right:CompareRow[], reasons:string[]=[], changedFields:number[]=[]) =>
    groups.push({category,left,right,reasons,changedFields});
  function index(rows: readonly CompareRow[], side: 'left' | 'right') {
    const byKey = new Map<string,CompareRow[]>(), originalKeys=new Set<string>(), records=new Set<number>();
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.row) || row.row < 1 || !Number.isSafeInteger(row.record)
        || row.record < 1 || records.has(row.record) || !isScalar(row.key) || !Array.isArray(row.values) || !row.values.every(isScalar)) {
        throw new TypeError('Invalid comparison row');
      }
      records.add(row.record);
      const separate=(c:'invalid_key'|'missing_key')=> side === 'left' ? add(c,[row],[]) : add(c,[],[row]);
      if (row.key !== null && typeof row.key !== 'string') {separate('invalid_key');continue;}
      const key=trim&&row.key!==null ? row.key.trim() : row.key;
      if (key===null||key===''){separate('missing_key');continue;}
      originalKeys.add(row.key as string);
      const group=byKey.get(key);
      if(group)group.push(row);else byKey.set(key,[row]);
    }
    return {byKey,originalKeys};
  }
  const a=index(left,'left'), b=index(right,'right');
  for(const key of new Set([...a.byKey.keys(),...b.byKey.keys()])){
    const l=a.byKey.get(key)??[],r=b.byKey.get(key)??[];
    if(l.length>1||r.length>1){
      const reasons:string[]=[];
      for(const [side,rows] of [['left',l],['right',r]] as const){
        if(rows.length>1) reasons.push('duplicate_'+side);
        if(trim&&new Set(rows.map(x=>x.key)).size>1) reasons.push('trim_collision_'+side);
      }
      add('conflict',l,r,reasons);
    }else if(!r.length)add('only_left',l,r);
    else if(!l.length)add('only_right',l,r);
    else{
      const lv=l[0]!.values, rv=r[0]!.values,changedFields:number[]=[];
      if(lv.length!==rv.length)throw new TypeError('Inconsistent field mappings');
      for(let i=0;i<lv.length;i++)if(!Object.is(lv[i],rv[i]))changedFields.push(i);
      add(changedFields.length?'different':'equal',l,r,[],changedFields);
    }
  }
  const counts=Object.fromEntries(COMPARE_CATEGORIES.map(c=>[c,{left:0,right:0}])) as CompareSummary['counts'];
  const physical={left:0,right:0};
  const joinedPairs={equal:0,different:0};
  for(const g of groups){
    counts[g.category].left+=g.left.length; counts[g.category].right+=g.right.length;
    physical.left+=g.left.length; physical.right+=g.right.length;
    if(g.category==='equal'||g.category==='different')joinedPairs[g.category]++;
  }
  if(physical.left!==left.length||physical.right!==right.length)throw new Error('Row conservation violated');
  const summary:CompareSummary={counts,physical,joinedPairs,
    uniqueOriginalNonblankKeys:{left:a.originalKeys.size,right:b.originalKeys.size},
    uniqueMatchingKeys:{left:a.byKey.size,right:b.byKey.size}};
  return {summary,groups};
}
