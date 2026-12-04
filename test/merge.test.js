import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, credentialVersion } from '../server/security.js';
import { mutate, previewMerge, principal, snapshot } from '../server/service.js';

const credential = { passwordHash: hashPassword('test1234') };
const env = { ADMIN_PASSWORD_HASH: credential.passwordHash };
const admin = { id: 'admin', role: 'admin', name: '관리자', credential };
function fixture() {
  return {
    members: {
      main: { id: 'main', name: '홍길동', phone: '01011112222', affiliation: '대표 소속', password: 'main1234', role: 'member' },
      duplicate: { id: 'duplicate', name: '홍길동', phone: '01033334444', affiliation: '과거 소속', password: 'old12345', role: 'subAdmin' },
      third: { id: 'third', name: '홍길동', phone: '01055556666', role: 'member' },
    },
    mileageRecords: {
      first: { id: 'first', memberId: 'main', memberName: '홍길동', type: 'earn', amount: 60000, volume: '3', issue: '5', paperTitle: '논문', editorId: 'originalEditor', createdAt: '2026-01-01' },
      second: { id: 'second', memberId: 'duplicate', memberName: '홍길동', type: 'earn', amount: 30000, volume: '3', issue: '5', paperTitle: '논문' },
    },
    usageRequests: { request: { id: 'request', memberId: 'duplicate', status: 'pending', amount: 100000 } },
    pwRequests: { pw: { id: 'pw', memberId: 'duplicate', name: '홍길동', phone: '01033334444' } },
    messages: { unrelated: { content: '보존' } },
  };
}
function merge(root, sourceIds = ['duplicate']) {
  const input = { targetId: 'main', sourceIds };
  return mutate(root, admin, 'mergeMembers', { ...input, version: previewMerge(root, admin, input).version, password: 'test1234', reason: '동일인 중복 가입', confirmed: true }, env);
}

test('merging 60,000 + 30,000 preserves all records and archives originals without secrets', () => {
  const root = fixture();
  const duplicateSession = { id: 'duplicate', version: credentialVersion(root.members.duplicate) };
  const mainBefore = structuredClone(root.members.main);
  const preview = previewMerge(root, admin, { targetId: 'main', sourceIds: ['duplicate'] });
  assert.equal(preview.total.balance, 90000);
  assert.equal(preview.overlaps.length, 1);
  const result = merge(root);
  assert.deepEqual(root.members.main, mainBefore);
  assert.equal(root.members.duplicate, undefined);
  assert.equal(root.mileageRecords.second.memberId, 'main');
  assert.equal(root.mileageRecords.second.originalMemberId, 'duplicate');
  assert.equal(root.mileageRecords.first.editorId, 'originalEditor');
  assert.equal(root.mileageRecords.first.createdAt, '2026-01-01');
  assert.equal(root.usageRequests.request.memberId, 'main');
  assert.equal(root.pwRequests.pw.phone, root.members.main.phone);
  assert.equal(root.messages.unrelated.content, '보존');
  const log = Object.values(root.accountMerges)[0];
  assert.equal(log.total.balance, 90000);
  assert.equal(log.originalRecords.mileageRecords[1].memberId, 'duplicate');
  assert.equal(log.sources[0].affiliation, '과거 소속');
  assert.doesNotMatch(JSON.stringify(log), /password|old12345|main1234/);
  assert.equal(result.data.accountMerges.length, 1);
  assert.throws(() => principal(root, duplicateSession, env), (error) => error.status === 401);
  assert.equal(snapshot(root, { ...root.members.main, credential: root.members.main }).data.accountMerges.length, 0);
  assert.equal(snapshot(root, { id: 'staff', role: 'subAdmin' }).data.accountMerges.length, 0);
});

test('multiple accounts include use and deduct amounts and allow a later merge without overwriting history', () => {
  const root = fixture();
  root.mileageRecords.use = { id: 'use', memberId: 'duplicate', type: 'use', amount: 10000 };
  root.mileageRecords.deduct = { id: 'deduct', memberId: 'third', type: 'deduct', amount: 5000 };
  assert.equal(previewMerge(root, admin, { targetId: 'main', sourceIds: ['duplicate', 'third'] }).total.balance, 75000);
  merge(root);
  merge(root, ['third']);
  assert.equal(Object.values(root.accountMerges).length, 2);
  assert.equal(Object.values(root.accountMerges).find((entry) => entry.sources[0].id === 'third').total.balance, 75000);
  assert.equal(Object.values(root.members).length, 1);
  assert.equal(Object.values(root.mileageRecords).length, 4);
});

test('server rejects unauthorized, stale, self, missing, unconfirmed and repeated merges', () => {
  const root = fixture();
  const input = { targetId: 'main', sourceIds: ['duplicate'] };
  assert.throws(() => previewMerge(root, { id: 'staff', role: 'subAdmin' }, input), (error) => error.status === 403);
  assert.throws(() => mutate(root, { id: 'main', role: 'member' }, 'mergeMembers', input, env), (error) => error.status === 403);
  assert.throws(() => previewMerge(root, admin, { targetId: 'main', sourceIds: ['main'] }));
  assert.throws(() => previewMerge(root, admin, { targetId: 'main', sourceIds: ['missing'] }));
  const confirmed = { ...input, version: previewMerge(root, admin, input).version, password: 'test1234', reason: '검증', confirmed: true };
  const before = structuredClone(root);
  assert.throws(() => mutate(root, admin, 'mergeMembers', { ...confirmed, password: 'wrong123' }, env));
  assert.throws(() => mutate(root, admin, 'mergeMembers', { ...confirmed, confirmed: false }, env));
  assert.deepEqual(root, before);
  root.mileageRecords.second.amount = 60000;
  const changed = structuredClone(root);
  assert.throws(() => mutate(root, admin, 'mergeMembers', confirmed, env), (error) => error.status === 409);
  assert.deepEqual(root, changed);
  merge(root);
  assert.throws(() => mutate(root, admin, 'mergeMembers', confirmed, env), (error) => error.status === 404);
  assert.equal(Object.values(root.accountMerges).length, 1);
});

test('merge preserves balances beyond the normal accrual cap and history cannot be deleted through the API', () => {
  const root = fixture();
  root.mileageRecords.first.amount = 1200000;
  merge(root);
  const log = Object.values(root.accountMerges)[0];
  assert.equal(log.total.balance, 1230000);
  const merged = structuredClone(root);
  assert.throws(() => mutate(root, admin, 'deleteHistory', { kind: 'accountMerges', ids: [log.id], password: 'test1234', reason: '삭제' }, env), (error) => error.status === 403);
  assert.deepEqual(root, merged);
});
