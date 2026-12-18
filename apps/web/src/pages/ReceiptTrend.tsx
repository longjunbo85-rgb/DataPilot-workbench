import type {RepaymentBasisState,RepaymentValueState} from '@datapilot/contracts';
import type {TripleRepaymentValueState} from '@datapilot/contracts';

type ChartPoint={asOf:string;ref:{receiptId:string};value:{percent:string|null}|null;
  basis:RepaymentBasisState;valueState:RepaymentValueState|TripleRepaymentValueState};
const basisName={aligned:'绑定相符',drift:'依据已变',archived:'项目归档',unavailable:'当前来源不可用'};
const valueName={verified:'独立复算一致',incomplete:'覆盖不足','undefined-ratio':'分母为零',
  'missing-group':'该期无此分组','choose-subject':'尚未选择主体','missing-subject':'该期无此主体'};

export function ReceiptTrend({points}:{points:readonly ChartPoint[]}){
  const usable=points.filter(p=>p.value?.percent!=null);
  const newest=points.at(-1)!;
  if(!usable.length)return <div className="ra-chart ra-no-chart" data-testid="ra-chart">
    <p>选定范围没有可画的比率。</p><small>覆盖不足、无该分组和零分母都按缺口处理，不补零。</small>
  </div>;
  // Decimal strings stay exact in the table, labels and export. Floats are only
  // used to place dots in a picture, never to compute a metric or return a value.
  const val=usable.map(p=>Number(p.value!.percent)),min=Math.min(0,...val),max=Math.max(100,...val);
  const axis=new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
  const first=Date.parse(points[0]!.asOf),last=Date.parse(newest.asOf);
  const x=(p:ChartPoint)=>first===last?284:77+420*(Date.parse(p.asOf)-first)/(last-first);
  const ordinate=(v:number)=>119-94*(v-min)/(max-min);
  const y=(p:ChartPoint)=>ordinate(Number(p.value!.percent));
  const ticks=Array.from({length:5},(_,i)=>min+(max-min)*i/4);
  const line=points.slice(1).flatMap((p,i)=>{
    const prev=points[i]!;
    return p.value?.percent==null||prev.value?.percent==null?[]:[{from:prev,to:p}];
  });
  return <figure className="ra-chart" data-testid="ra-chart">
    <svg role="img" aria-label={'累计回款率趋势，'+usable.length+' 个有值截止日。精确数字见下表。'}
      focusable="false" viewBox="0 0 520 136" preserveAspectRatio="xMidYMid meet">
      {ticks.map(t=><g key={t}><path d={'M67 '+ordinate(t)+' H504'} className="ra-grid"/>
        <text x={62} y={ordinate(t)+5} textAnchor="end">{axis.format(t)+'%'}</text></g>)}
      {line.map(({from,to})=><line key={to.ref.receiptId} x1={x(from)} x2={x(to)} y1={y(from)} y2={y(to)}
        className="ra-segment" data-history={from.basis!=='aligned'||to.basis!=='aligned'}/>)}
      {usable.map(p=><g key={p.ref.receiptId} data-testid="ra-plot-point" data-date={p.asOf} data-value={p.value!.percent}>
        <circle cx={x(p)} cy={y(p)} r={6} className="ra-dot" data-history={p.basis!=='aligned'}/>
        <title>{p.asOf+' · '+p.value!.percent+'% · '+basisName[p.basis]}</title>
      </g>)}
      {points.filter(p=>p.value?.percent==null).map(p=><g key={p.ref.receiptId}>
        <path d={'M'+(x(p)-4)+' 111 l8 8 m0 -8 l-8 8'} className="ra-gap"/><title>{p.asOf+' · '+valueName[p.valueState]}</title>
      </g>)}
    </svg>
    <div className="ra-axis-dates" aria-hidden="true"><span>{points[0]!.asOf}</span>
      {points.length>1&&<span>{newest.asOf}</span>}</div>
    <figcaption>点对应原回执；虚线表示依据已变或不可用{usable.length!==points.length?'，× 表示没有比率':''}。日期之间不是逐月增量。</figcaption>
  </figure>;
}
export function Quantity({value,money=false}:{value:string|null|undefined;money?:boolean}){
  return value==null?<span className="ra-faint" aria-label="无值">—</span>:<>{value}{money?'':'%'}</>;
}
