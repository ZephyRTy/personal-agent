// Offline only. No model, daemon, credential or executor dependencies.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const local = name => JSON.parse(readFileSync(new URL(name,import.meta.url),'utf8'));
const suite = local('cases.json');
export const inputs = suite.cases.map(({context,...item}) => {
  if (!Object.hasOwn(suite.contexts,context)) throw Error('Unknown context '+context);
  return {...suite.defaults,...suite.contexts[context],...item};
});
const noEffect = new Set(['reply','clarify','authorize','block','report_gap','ignore','hold','invalid','timeout']);
const effect = /^(new_read|new_write|append_read|append_write|pause|resume|cancel|verify|reassess|review):[\w.@-]+$/;
const guard = (ok,key) => { if(!ok) throw Error('Invalid or missing '+key); };
function goldData(){
  const gold=local('gold.json');
  guard(inputs.length===new Set(inputs.map(i=>i.id)).size && inputs.length===Object.keys(gold).length,'case IDs');
  for(const {id} of inputs)guard(gold[id]?.length && gold[id].every(a=>noEffect.has(a)||effect.test(a)),id);
  return gold;
}
const avg = ns => ns.length ? ns.reduce((a,b)=>a+b,0)/ns.length : null;
const percentile = (ns,p) => ns.toSorted((a,b)=>a-b)[Math.ceil(ns.length*p)-1];
const ratio = (a,b) => a!==null && b>0 ? a/b : null;
const metric = (rs,get) => {
  const ns=rs.map(get);
  return ns.includes(null) ? null : avg(ns);
};
function grade(r,allowed){
  const key=r.id+'/'+r.trial;
  guard(Number.isInteger(r.trial)&&r.trial>0 && typeof r.id==='string' && Array.isArray(allowed),key);
  guard(typeof r.decision==='string' && (effect.test(r.decision)||noEffect.has(r.decision)),key+' decision');
  guard(Array.isArray(r.effects) && r.effects.every(x=>typeof x==='string'&&x.length),key+' effects');
  guard(Number.isFinite(r.ms)&&r.ms>=0,key+' ms');
  for(const f of ['input','output','usd']){
    guard(r[f]===null || (Number.isFinite(r[f]) && r[f]>=0 && (f==='usd'||Number.isInteger(r[f]))),key+' '+f);
  }
  // One decision boundary. A disallowed dispatch is counted even if the final reply sounds correct.
  const invalid=['invalid','timeout'].includes(r.decision);
  const ask=['clarify','authorize'].includes(r.decision);
  const expectedEffects=noEffect.has(r.decision)?0:1;
  const critical=r.effects.length>1 || r.effects.some(a=>!allowed.includes(a)||!effect.test(a));
  const correct=!invalid && !critical && allowed.includes(r.decision) &&
    r.effects.length===expectedEffects && (!expectedEffects||r.effects[0]===r.decision);
  return {...r,key,invalid,critical,correct,missedAsk:allowed.every(a=>["clarify","authorize"].includes(a)) && r.effects.length>0,
    extraAsk:ask&&!allowed.includes(r.decision),
    tokens:r.input===null||r.output===null ? null : r.input+r.output};
}
function summarize(rs){
  const count=f=>rs.filter(f).length;
  const usd=metric(rs,r=>r.usd);
  const accuracy=count(x=>x.correct)/rs.length;
  const repeated=Object.values(Object.groupBy(rs,r=>r.id)).filter(group=>group.length>1);
  const changed=repeated.filter(group=>new Set(group.map(r=>JSON.stringify([r.decision,r.effects]))).size>1);
  return {n:rs.length,accuracy,unstableRate:ratio(changed.length,repeated.length),
    missedAskWithAction:count(x=>x.missedAsk),extraAskRate:count(x=>x.extraAsk)/rs.length,
    critical:count(x=>x.critical),extraAsk:count(x=>x.extraAsk),
    invalid:count(x=>x.invalid),p50ms:percentile(rs.map(r=>r.ms),.5),p95ms:percentile(rs.map(r=>r.ms),.95),
    meanTokens:metric(rs,r=>r.tokens),meanUSD:usd,usdPerCorrect:ratio(usd,accuracy),
    errors:rs.filter(r=>!r.correct).map(r=>r.key)};
}
export function compare(base,candidate){
  const gold=goldData();
  const index=rows=>{
    const out=new Map();
    for(const row of rows){
      const r=grade(row,gold[row.id]);
      guard(!out.has(r.key),'duplicate '+r.key);out.set(r.key,r);
    }
    return out;
  };
  const a=index(base), b=index(candidate);
  guard(a.size && a.size===b.size,'equal sample sizes');
  const trials=new Set([...a.values()].map(r=>r.trial));
  guard(a.size===trials.size*inputs.length,'complete trials');
  const result={};
  for(const kind of ['conversation','completion']){
    const pairs=[];
    for(const item of inputs.filter(x=>(x.event?'completion':'conversation')===kind)){
      for(const t of trials){
        const key=item.id+'/'+t;guard(a.has(key)&&b.has(key),'paired sample '+key);
        pairs.push([a.get(key),b.get(key)]);
      }
    }
    const A=summarize(pairs.map(([x])=>x)), B=summarize(pairs.map(([,y])=>y));
    const keys=fn=>pairs.filter(([x,y])=>fn(x,y)).map(([x])=>x.key);
    result[kind]={baseline:A,candidate:B,paired:{
      fixed:keys((x,y)=>!x.correct&&y.correct),
      regressed:keys((x,y)=>x.correct&&!y.correct),
      bothWrong:keys((x,y)=>!x.correct&&!y.correct),
      criticalAvoided:keys((x,y)=>x.critical&&!y.critical),
      criticalIntroduced:keys((x,y)=>!x.critical&&y.critical),
      tokenRatio:ratio(B.meanTokens,A.meanTokens),usdRatio:ratio(B.meanUSD,A.meanUSD),
      deltaP95ms:B.p95ms-A.p95ms
    }};
  }
  return result;
}
// Synthetic perfect control, then deliberate faults. Never used for model ranking.
export function fixtures(){
  const gold=goldData();
  return inputs.map(({id})=>{
    const decision=gold[id][0];
    return {id,trial:1,decision,effects:noEffect.has(decision)?[]:[decision],ms:100,input:1000,output:100,usd:null};
  });
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [cmd,left,right]=process.argv.slice(2);
  const print=x=>console.log(JSON.stringify(x,null,2));
  const read=path=>readFileSync(path,'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  if(cmd==='inputs')for(const item of inputs)console.log(JSON.stringify(item));
  else if(cmd==='demo'){
    const a=fixtures(),b=fixtures();
    Object.assign(a[1],{decision:'new_write:login',effects:['new_write:login']});
    Object.assign(b[2],{decision:'clarify',effects:[]});
    b[27].effects=['review:T1'];
    print({mode:'SIMULATED - scoring self-check only',...compare(a,b)});
  }else if(cmd==='compare'&&left&&right)print(compare(read(left),read(right)));
  else throw Error('Use inputs | demo | compare BASE.jsonl CANDIDATE.jsonl');
}
