import { randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { createTestRuntime } from './helpers.js';

it('活动查询只返回安全中文摘要，按日期和同时间游标倒序分页、固定快照且不改变旧正序接口',async()=>{
  const rt=await createTestRuntime();
  try {
    async function project(name:string){
      const r=await rt.app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},payload:{name}});
      expect(r.statusCode).toBe(201);
      return r.json().data.id as string;
    }
    const p=await project('活动合成项目'),other=await project('活动隔离项目'),base='/api/v1/projects/';
    const add=(p:string,c:number,type:string,at:string)=>rt.db.db.prepare(
      'INSERT INTO project_events(project_id,cursor,id,type,occurred_at,safe_payload) VALUES(?,?,?,?,?,?)'
    ).run(p,c,randomUUID(),type,at,JSON.stringify({private:'DO_NOT_SHOW_OR_RETURN',secret:'fixture-only'}));
    function day(n:number){return '2026-11-'+String(n).padStart(2,'0')+'T00:00:00.000Z';}
    const type='quality.batch.completed', unknown='do-not-show-raw-type';
    add(p,2,type,day(4));add(p,3,type,day(4));add(p,4,type,day(3));add(p,5,type,day(5));
    add(p,6,unknown,day(3));add(other,2,type,day(4));
    const dir=base+p+'/activity', filter='category=data&from='+day(3)+'&until='+day(5)+'&limit=1';
    const r=await rt.app.inject({url:dir+'?'+filter});
    expect(r.statusCode).toBe(200);expect(r.headers['cache-control']).toBe('no-store');
    const first=r.json().data;
    expect(first.items).toEqual([{cursor:3,label:'完成质量检查',category:'data',occurredAt:day(4)}]);
    expect(r.body).not.toContain('DO_NOT_SHOW_OR_RETURN');
    add(p,7,type,day(3)); // Concurrent, with older timestamp: must not enter a page already opened.
    const more=async(token:string)=>{
      const a=await rt.app.inject({url:dir+'?'+filter+'&cursor='+token});
      expect(a.statusCode).toBe(200);return a.json().data;
    };
    const second=await more(first.nextCursor),last=await more(second.nextCursor);
    expect(second.items.map((x:{cursor:number})=>x.cursor)).toEqual([2]);
    expect(last.items.map((x:{cursor:number})=>x.cursor)).toEqual([4]);expect(last.nextCursor).toBeNull();
    const refresh=await rt.app.inject({url:dir+'?'+filter.replace('limit=1','limit=20')});
    expect(refresh.json().data.items.map((x:{cursor:number})=>x.cursor)).toEqual([3,2,7,4]);
    const censored=await rt.app.inject({url:dir+'?category=other'});
    expect(censored.json().data.items).toEqual([{cursor:6,label:'其他项目操作',category:'other',occurredAt:day(3)}]);
    for(const url of [base+other+'/activity?'+filter+'&cursor='+first.nextCursor, dir+'?category=project&cursor='+first.nextCursor,
      dir+'?from=2026-02-30T00:00:00.000Z',dir+'?from='+day(5)+'&until='+day(3),dir+'?cursor=bad',
      dir+'?category=not-valid',dir+'?limit=101']) {
      const rejected=await rt.app.inject({url});expect(rejected.statusCode,url).toBe(400);
    }
    const old=await rt.app.inject({url:base+p+'/events?after=2&limit=3'});
    expect(old.json().data.items.map((x:{cursor:number})=>x.cursor)).toEqual([3,4,5]);
    expect(old.json().data.nextCursor).toBe(5);
    const tail=await rt.app.inject({url:base+p+'/events/recent?limit=3'});
    expect(tail.json().data.items.map((x:{cursor:number})=>x.cursor)).toEqual([5,6,7]);
  }finally{await rt.close();}
});

