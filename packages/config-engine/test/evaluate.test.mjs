import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateFlag} from '../src/evaluate.mjs';
const company='550e8400-e29b-41d4-a716-446655440000';
const definition={key:'onboarding',product:'central',defaultValue:false};
const context={product:'central',environment:'staging',companyId:company,cohorts:['beta']};
const base={product:'central',environment:'staging',value:true,percentage:100,expiresAt:null,revision:1};
test('defaults fail closed',()=>assert.deepEqual(evaluateFlag({definition,context,salt:'some-salt'}),{key:'onboarding',value:false,revision:0,source:'default'}));
test('company targeting wins, expiry falls back',()=>{const overrides=[{...base,target:{cohort:'beta'}},{...base,value:false,revision:2,target:{companyId:company}}];assert.equal(evaluateFlag({definition,context,overrides,salt:'some-salt'}).value,false);assert.equal(evaluateFlag({definition,context,overrides:[{...base,expiresAt:'2020-01-01T00:00:00.000Z',target:{}}],salt:'some-salt'}).value,false);});
const upperCompany=company.toUpperCase();
const companyCtx=id=>({product:'central',environment:'staging',companyId:id,cohorts:[]});
test('a company id in upper case matches the same company-targeted override as lower case',()=>{
 const overrides=[{...base,value:true,target:{companyId:company}}];
 assert.equal(evaluateFlag({definition,context:companyCtx(upperCompany),overrides,salt:'some-salt'}).source,'override');
});
test('a company id in upper case gets the same rollout decision as lower case',()=>{
 const overrides=[{...base,percentage:50,target:{}}];
 for(let i=0;i<40;i++){
  const id=company.slice(0,35)+(i%16).toString(16)+company.slice(36);
  const lower=evaluateFlag({definition,context:companyCtx(id),overrides,salt:'some-salt'});
  const upper=evaluateFlag({definition,context:companyCtx(id.toUpperCase()),overrides,salt:'some-salt'});
  assert.deepEqual([upper.value,upper.source],[lower.value,lower.source],id);
 }
});
test('a 0 percent rollout never applies and a 100 percent rollout always applies',()=>{
 for(let i=0;i<40;i++){
  const id=company.slice(0,35)+(i%16).toString(16)+company.slice(36);
  const zero=evaluateFlag({definition,context:companyCtx(id),overrides:[{...base,percentage:0,target:{}}],salt:'some-salt'});
  assert.deepEqual([zero.value,zero.source],[false,'default'],id);
  const full=evaluateFlag({definition,context:companyCtx(id),overrides:[{...base,percentage:100,target:{}}],salt:'some-salt'});
  assert.deepEqual([full.value,full.source],[true,'override'],id);
 }
});
test('a missing or malformed company id is refused rather than served an override',()=>{
 const overrides=[{...base,target:{}}];
 for(const id of [undefined,null,'','not-a-uuid']) assert.throws(()=>evaluateFlag({definition,context:companyCtx(id),overrides,salt:'some-salt'}),e=>e.code==='invalid_company_id');
});
test('no overrides at all serves the declared default with source default',()=>{
 assert.deepEqual(evaluateFlag({definition,context:companyCtx(company),overrides:[],salt:'some-salt'}),{key:'onboarding',value:false,revision:0,source:'default'});
});
