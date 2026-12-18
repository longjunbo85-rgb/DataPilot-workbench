import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ACTIVITY_GROUPS, PROJECT_ACTIVITY_TYPES, describeProjectActivity, isIsoUtcDateTime,
  type ActivityGroup, type ProjectActivityPage } from '@datapilot/contracts';
import { AppError } from '../../errors.js';

export type ProjectActivityQuery={category?:ActivityGroup;from?:string;until?:string;cursor?:string;limit:number};
type Mark={max:number;at:string;cursor:number};
function invalid(message:string):never {throw new AppError(400,'VALIDATION_FAILED',message);}
function date(v:unknown){return typeof v==='string'&&isIsoUtcDateTime(v);}
function integer(v:unknown){return typeof v==='number'&&Number.isSafeInteger(v)&&v>0;}
function parse(token:string,key:string):Mark {
  if(token.length>400||!/^[\w-]+$/.test(token))return invalid('活动游标无效，请刷新');
  try {
    const bytes=Buffer.from(token,'base64url'), data=JSON.parse(bytes.toString('utf8'));
    if(bytes.toString('base64url')!==token||!Array.isArray(data)||data.length!==5||data[0]!==1||
       data[1]!==key||!integer(data[2])||!date(data[3])||!integer(data[4])||data[4]>data[2])throw Error();
    return {max:data[2],at:data[3],cursor:data[4]};
  }catch{return invalid('活动游标与项目或筛选不匹配，请刷新');}
}
const typesByGroup=new Map<ActivityGroup,string[]>();
for(const t of PROJECT_ACTIVITY_TYPES){
  const {category}=describeProjectActivity(t);
  const list=typesByGroup.get(category)??[];
  list.push(t);typesByGroup.set(category,list);
}

/** A descending, public-to-this-workspace projection, distinct from the
 * ascending resumable feed. Never SELECT task ids, payloads, or audit data. */
export function queryProjectActivity(db:DatabaseSync,projectId:string,q:ProjectActivityQuery):ProjectActivityPage {
  const {category,from,until,cursor,limit}=q;
  if(!integer(limit)||limit>100||(category!==undefined&&!Object.hasOwn(ACTIVITY_GROUPS,category))||
      (from!==undefined&&!date(from))||(until!==undefined&&!date(until))||
      (from!==undefined&&until!==undefined&&from>=until))return invalid('活动筛选参数或日期区间无效');
  const key=JSON.stringify([projectId,category??null,from??null,until??null]);
  const mark=cursor===undefined?null:parse(cursor,key);
  const high=db.prepare('SELECT COALESCE(MAX(cursor),0) AS high FROM project_events WHERE project_id=?')
    .get(projectId)?.high as number;
  const max=mark?.max??high;
  if(max>high)return invalid('活动记录已变化，请刷新');
  const clauses=['project_id = ?','cursor <= ?'], args:SQLInputValue[]=[projectId,max];
  if(from){clauses.push('occurred_at >= ?');args.push(from);}
  if(until){clauses.push('occurred_at < ?');args.push(until);}
  if(mark){clauses.push('(occurred_at, cursor) < (?, ?)');args.push(mark.at,mark.cursor);}
  if(category){
    const types=category==='other'?PROJECT_ACTIVITY_TYPES:typesByGroup.get(category)??[];
    if(!types.length&&category!=='other')return {items:[],nextCursor:null};
    if(types.length){
      const holders=types.map(()=>'?').join(',');
      clauses.push('type '+(category==='other'?'NOT IN':'IN')+' ('+holders+')');
      args.push(...types);
    }
  }
  const rows=db.prepare('SELECT cursor,type,occurred_at FROM project_events WHERE '+clauses.join(' AND ')+
    ' ORDER BY occurred_at DESC,cursor DESC LIMIT ?').all(...args,limit+1) as unknown as
    {cursor:number;type:string;occurred_at:string}[];
  const items=rows.slice(0,limit).map(r=>({cursor:r.cursor,occurredAt:r.occurred_at,...describeProjectActivity(r.type)}));
  const last=items.at(-1);
  return {items,nextCursor:rows.length>limit&&last
    ?Buffer.from(JSON.stringify([1,key,max,last.occurredAt,last.cursor])).toString('base64url'):null};
}
