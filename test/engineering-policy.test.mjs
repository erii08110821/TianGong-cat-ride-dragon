import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import { applyDispatchPolicy, chooseEngineeringTier, contextBudget, dispatchBudget, resolvePlannedTiers } from '../src/core/engineering-policy.mjs';
import { checkWriteScopesConflict, getBlueprintSchedule, sanitizeBlueprint } from '../src/core/blueprint.mjs';

const qg = DEFAULT_SETTINGS.modules.quotaGuard;
const plan = () => sanitizeBlueprint({ kind: 'engineering', version: 3, orchestration:'swarm', acceptanceVersion: 1, status:'executing',
  createdAt:100, phases: [{ id: 'P1', slices: Array.from({length: 6}, (_,i) => ({ id:'S'+i, tier:'auto', owner:'worker-'+i,
    writeScopes:['src/'+i+'.js'], inputs:['spec/guide.md'], dependsOn:[], verifyCmd:'npm test' })) }, { id: 'P2' }] });
const quota = remainingPct => ({fiveHour:{fresh:true,remainingPct}});
const history = {samples:6,projects:3,l2Samples:5,l2Projects:2,timedSamples:5,l2RepairRate:0.6,repairRate:0.5,medianMs:40000};
function fixture() {
  const bp=plan();
  const slices=bp.phases[0].stages.build.waves[0].slices;
  const schedule = {ready:slices.map(slice=>({...slice,slice,phaseId:'P1',remainingDepth:1,unblockCount:0})),blocked:[],suggestions:[],inProgress:[]};
  const decide = data => {const s=structuredClone(schedule);applyDispatchPolicy(bp,s,{qg,...data},checkWriteScopesConflict);return s;};
  return {bp,slices,schedule,decide};
}

test('额度窗口取更紧一侧，失鲜与自带密钥不误限流；冻结只收不发且保留就绪事实',()=>{
  const {decide}=fixture();
  for(const [remaining,expected] of [[100,6],[15,4],[10,2],[7,1],[5,0]]){
    const s=decide({quota:quota(remaining)});
    assert.equal(s.batch.length,expected);assert.equal(s.ready.length,6);
    assert.equal(s.deferred.length,6-expected);
  }
  assert.equal(decide({quota:{...quota(90),weekly:{fresh:true,remainingPct:3}}}).batch.length,1);
  assert.equal(decide({quota:{fiveHour:{fresh:false,remainingPct:0}}}).batch.length,6);
  assert.equal(decide({quota:{...quota(0),byok:{active:true}}}).batch.length,6);
});

test('预算区间随末项切换；在途占用计入并发，单项高压不自动触发换棒',()=>{
  const {bp,schedule,decide}=fixture();
  assert.equal(contextBudget(bp,qg,null),null);
  assert.equal(decide({tokens:225000}).batch.length,3);
  assert.equal(decide({tokens:270000}).policy.budget.maxLines,80);
  assert.equal(decide({tokens:320000}).batch.length,1);
  schedule.inProgress.push({id:'worker'});
  assert.equal(decide({tokens:285000}).batch.length,0);
  bp.phases.pop();assert.equal(contextBudget(bp,qg,285000).ceiling,380000);
  assert.equal(decide({tokens:285000}).batch.length,2);
  assert.equal(decide({qg:{...qg,sessionRelay:{enabled:false}},tokens:285000}).batch.length,5);
});

test('预防水位同阶段末片补位不放行新阶段或触线额度',()=>{
  const {schedule,decide}=fixture();
  schedule.inProgress=[{id:'running',phaseId:'P1'}];
  schedule.ready.slice(1).forEach(s=>s.phaseId='P2');
  assert.deepEqual(decide({tokens:310000}).batch.map(s=>s.id),['S0']);
  assert.equal(decide({tokens:310000,quota:quota(7)}).batch.length,0);
  schedule.ready[1].phaseId='P1';
  assert.equal(decide({tokens:310000}).batch.length,0);
});

test('吞吐只看本代际已交回快照，缺失、跨棒与暂停时间不参与',()=>{
  const {bp,schedule}=fixture();
  bp.runtime.attempts = Array.from({length:6},(_,i)=>({generation:1,mode:'implement',status:'handed_back',snapshotAfter:'a'.repeat(64),
    requestedAt:1000+i*200000,endedAt:1000+i*200000+(i<3?20000:90000)}));
  assert.equal(dispatchBudget(bp,schedule,{qg}).limit,3);
  bp.runtime.attempts[0].snapshotAfter='';assert.equal(dispatchBudget(bp,schedule,{qg}).limit,6);
  bp.runtime.attempts[0].snapshotAfter='a'.repeat(64);bp.runtime.generation=2;
  assert.equal(dispatchBudget(bp,schedule,{qg}).throughput,null);
  bp.runtime.generation=1;bp.runtime.resumedAt=120000;
  assert.equal(dispatchBudget(bp,schedule,{qg}).throughput,null);
});

test('同优先级长线先开工，保留冲突门禁，异常线不占推荐位',()=>{
  const {schedule,decide}=fixture();
  const experience={bySlice:{S4:history}};
  assert.equal(decide({experience}).batch[0].id,'S4');
  schedule.ready[3].writeScopes=['src/4.js'];
  const s=decide({experience,recovery:{deferredSliceIds:['S0'],prioritySliceIds:['S2']}});
  assert.deepEqual(s.batch.map(x=>x.id),['S2','S4','S1','S5']);
  assert.deepEqual(s.deferred.map(x=>x.id),['S0','S3']);
  schedule.globalBlockReason='暂停';assert.equal(decide({}).policy,undefined);
});

test('自动定档不替代显式档位，尊重结构难度、可信历史与已批准决定',()=>{
  const {bp,slices}=fixture();
  const tier=(h,req=[])=>chooseEngineeringTier(slices[0],req,h).tier;
  assert.equal(tier({...history,projects:1}),'L2');assert.equal(tier({...history,samples:4}),'L2');
  assert.equal(tier(history),'L1');assert.equal(tier({...history,l1Samples:4,l1RepairRate:0.8}),'L2');
  assert.equal(tier(null,[{sliceId:'S0',kind:'recovery'}]),'L1');
  slices[1].tier='L1'; delete slices[1].autoTier;
  const exp={bySlice:{S0:history}};
  resolvePlannedTiers(bp,exp);
  assert.equal(slices[0].tier,'L1');assert.equal(slices[1].tier,'L1');assert.equal(slices[2].tier,'L2');
  const next=plan();resolvePlannedTiers(next,{},bp);
  assert.equal(next.phases[0].stages.build.waves[0].slices[0].tier,'L1');
  assert.equal(getBlueprintSchedule(bp).batch.length,0,'没有批准，不能依据档位派工');
});
