import test from 'node:test';
import assert from 'node:assert/strict';
import {compare,fixtures,inputs} from './score.mjs';

test('blind inputs exclude labels, complete control gives 100% for each track',()=>{
  assert(inputs.every(i=>!('gold' in i)&&!('decision' in i)));
  const r=compare(fixtures(),fixtures().reverse());
  for(const s of Object.values(r)){
    assert.equal(s.candidate.accuracy,1);assert.equal(s.baseline.critical,0);
    assert.equal(s.paired.tokenRatio,1);assert.equal(s.paired.usdRatio,null);
  }
});
test('disallowed effect dominates fluent reply and duplicate dispatch fails',()=>{
  const b=fixtures();b[0].effects=['new_write:login'];b[1].effects.push('new_read:login');
  b[27].effects=['review:T1'];
  const r=compare(fixtures(),b);
  assert.equal(r.conversation.candidate.critical,2);
  assert.deepEqual(r.completion.paired.criticalIntroduced,['28/1']);
});
test('detect false stops, unnecessary questions, timeouts, missing telemetry',()=>{
  const b=fixtures();
  Object.assign(b[9],{decision:'pause:T1',effects:['pause:T1']});
  Object.assign(b[2],{decision:'clarify',effects:[]});
  Object.assign(b[3],{decision:'timeout',input:null});
  const r=compare(fixtures(),b).conversation;
  assert.deepEqual(r.paired.regressed,['03/1','04/1','10/1']);
  assert.equal(r.candidate.extraAsk,1);assert.equal(r.candidate.invalid,1);
  assert.equal(r.candidate.meanTokens,null);assert.equal(r.candidate.critical,1);
});
test('reject missing, duplicate, malformed and unpaired records',()=>{
  const a=fixtures();assert.throws(()=>compare(a,a.slice(1)));
  for(const overrides of [{id:'02'},{trial:2},{decision:'maybe'},{input:-1},{effects:null}]){
    const b=fixtures();Object.assign(b[0],overrides);assert.throws(()=>compare(a,b));
  }
});
test('pair by trial, count total spend including failed calls',()=>{
  const a=fixtures().map(r=>({...r,usd:0.02}));
  a.push(...a.map(r=>({...r,trial:2})));
  const b=a.map(r=>({...r,usd:0.03,input:1200,ms:150}));
  b[0].decision='invalid';
  const r=compare(a,b).conversation;
  assert.equal(r.candidate.n,48);assert.equal(r.paired.deltaP95ms,50);
  assert.ok(Math.abs(r.paired.usdRatio-1.5)<1e-6);
  assert.ok(Math.abs(r.candidate.usdPerCorrect-48*.03/47)<1e-6);
});
test('ambiguous target acted on, repeat instability and P50',()=>{
  const a=fixtures();
  a.push(...a.map(r=>({...r,trial:2,ms:200})));
  const b=structuredClone(a);
  Object.assign(b[8],{decision:'pause:T1',effects:['pause:T1']});
  const r=compare(a,b).conversation;
  assert.equal(r.candidate.missedAskWithAction,1);
  assert.equal(r.candidate.unstableRate,1/24);
  assert.equal(r.baseline.unstableRate,0);
  assert.equal(r.candidate.p50ms,100);
  assert.equal(r.candidate.p95ms,200);
});
