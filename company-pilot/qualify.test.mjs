import test from 'node:test';
import assert from 'node:assert/strict';
import { qualify } from './qualify.mjs';
const candidate = { companyId:'demo', name:'Example Buyer', industry:'chemicals', country:'India', evidenceUrl:'https://example.com/' };
const input = { companyId:'demo', mode:'draft_only', industry:'Chemicals', country:'India', candidates:[candidate] };
test('matching lead is a draft with unverified evidence', () => {
  const result = qualify(input);
  assert.equal(result.leads[0].score,100);
  assert.equal(result.status,'draft');
  assert.equal(result.evidenceVerified,false);
  assert.equal(result.approvalRequired,true);
});
test('nonmatching country scores lower', () => {
  assert.equal(qualify({...input,candidates:[{...candidate,country:'Japan'}]}).leads[0].score,60);
});
test('rejects cross-company candidate', () => assert.throws(() => qualify({...input,candidates:[{...candidate,companyId:'other'}]})));
test('rejects execution mode', () => assert.throws(() => qualify({...input,mode:'execute'})));
test('rejects duplicate normalized name', () => assert.throws(() => qualify({...input,candidates:[candidate,{...candidate,name:' example buyer '}]})));
test('rejects non-HTTPS evidence', () => assert.throws(() => qualify({...input,candidates:[{...candidate,evidenceUrl:'file:///etc/passwd'}]})));
test('rejects missing evidence', () => assert.throws(() => qualify({...input,candidates:[{...candidate,evidenceUrl:''}]})));
