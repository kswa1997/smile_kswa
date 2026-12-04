import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { createWorkbook } from '../server/workbook.js';
import { deliverMail, enqueueMail, mailState, prepareMailRetry, saveMailSettings } from '../server/mail.js';
import { mutate, snapshot } from '../server/service.js';
import { hashPassword, signSession } from '../server/security.js';
import { createHandler } from '../api/app.js';

const env = { MAIL_USER: 'sender@gmail.com', MAIL_APP_PASSWORD: 'test-only-not-a-real-password', SESSION_SECRET: 'test-session-secret-at-least-thirty-two-characters', ADMIN_PASSWORD_HASH: hashPassword('test1234') };
const admin = { id: 'admin', role: 'admin', name: '관리자', credential: { passwordHash: env.ADMIN_PASSWORD_HASH } };
function fixture() {
  return { members: { a: { id: 'a', name: '=홍길동', phone: '01012345678', affiliation: '학회', role: 'member', password: 'PRIVATE' } }, mileageRecords: { m: { id: 'm', memberId: 'a', memberName: '=홍길동', type: 'earn', amount: 60000, volume: '3', issue: '5', paperTitle: '논문' } }, _security: { privateKey: 'DO-NOT-EXPORT' } };
}
function database(initial = fixture()) {
  let root = structuredClone(initial);
  return { get: () => structuredClone(root), transact: async (action) => { const next = structuredClone(root); const result = await action(next); root = next; return structuredClone(result); } };
}

test('recipient settings accept one to three unique valid emails and remain administrator-only', () => {
  const root = fixture();
  assert.deepEqual(mailState(root).mailSettings.recipients, ['kswa1997@gmail.com']);
  for (const recipients of [[], ['invalid'], ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com'], ['a@x.com\r\nBcc: attacker@x.com']]) assert.throws(() => saveMailSettings(root, { recipients, enabled: true }));
  mutate(root, admin, 'saveMailSettings', { recipients: [' FIRST@gmail.com ', 'second@gmail.com', 'third@gmail.com'], enabled: true }, env);
  assert.deepEqual(root._mail.recipients, ['first@gmail.com', 'second@gmail.com', 'third@gmail.com']);
  assert.equal(snapshot(root, { id: 'a', role: 'member' }).data.mailSettings, undefined);
  assert.equal(snapshot(root, { id: 'staff', role: 'subAdmin' }).data.mailDeliveries, undefined);
  assert.throws(() => mutate(root, { id: 'staff', role: 'subAdmin' }, 'sendWorkbook', {}, env), (error) => error.status === 403);
  assert.throws(() => mutate(root, { id: 'a', role: 'member' }, 'saveMailSettings', { recipients: ['attacker@gmail.com'], enabled: true }, env), (error) => error.status === 403);
});

test('real XLSX contains numeric balances and safe literal text without credentials', async () => {
  const buffer = await createWorkbook(fixture());
  assert.equal(buffer.subarray(0, 2).toString(), 'PK');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  const members = book.getWorksheet('회원 및 잔액');
  assert.equal(members.getCell('B2').value, '=홍길동');
  assert.equal(members.getCell('I2').value, 60000);
  assert.equal(members.getCell('I2').type, ExcelJS.ValueType.Number);
  const content = JSON.stringify(book.model);
  assert.doesNotMatch(content, /PRIVATE|DO-NOT-EXPORT|passwordHash|MAIL_APP_PASSWORD/);
});

test('delivery sends an XLSX to three BCC recipients once and stores no attachment in Firebase', async () => {
  const root = fixture();
  saveMailSettings(root, { recipients: ['a@x.com', 'b@x.com', 'c@x.com'], enabled: true });
  const id = enqueueMail(root, admin, 'saveMileage');
  const db = database(root);
  let sends = 0;
  const send = async (message) => {
    sends++;
    assert.equal(message.bcc.length, 3);
    assert.equal(message.to, undefined);
    assert.equal(message.attachments[0].content.subarray(0, 2).toString(), 'PK');
    return { accepted: message.bcc };
  };
  const delivery = await deliverMail(id, { transact: db.transact, env, send });
  assert.equal(delivery.status, 'sent');
  assert.equal((await deliverMail(id, { transact: db.transact, env, send })).status, 'skipped');
  assert.equal(sends, 1);
  assert.equal(db.get()._mail.jobs[id].status, 'sent');
  assert.doesNotMatch(JSON.stringify(db.get()._mail), /contentType|base64|test-only-not-a-real-password/);
});

test('missing configuration and SMTP failure preserve data; retry builds a fresh workbook', async () => {
  const root = fixture(), id = enqueueMail(root, admin, 'saveMileage');
  const db = database(root);
  assert.equal((await deliverMail(id, { transact: db.transact, env: {}, send: () => { throw new Error('must not send'); } })).status, 'failed');
  assert.equal(db.get().mileageRecords.m.amount, 60000);
  await db.transact((current) => { current.mileageRecords.m.amount = 90000; prepareMailRetry(current, { id }); });
  let latestBalance;
  const delivery = await deliverMail(id, { transact: db.transact, env, send: async (message) => {
    const book = new ExcelJS.Workbook(); await book.xlsx.load(message.attachments[0].content);
    latestBalance = book.getWorksheet('회원 및 잔액').getCell('I2').value;
    return { accepted: message.bcc };
  } });
  assert.equal(delivery.status, 'sent');
  assert.equal(latestBalance, 90000);
  const failedRoot = fixture(), failedId = enqueueMail(failedRoot, admin, 'saveMileage'), failedDb = database(failedRoot);
  await deliverMail(failedId, { transact: failedDb.transact, env, send: async () => { throw new Error('SMTP secret should not be logged'); } });
  assert.equal(failedDb.get().mileageRecords.m.amount, 60000);
  assert.doesNotMatch(failedDb.get()._mail.jobs[failedId].error, /SMTP secret/);
});

test('automatic disable and stale in-flight retry controls prevent accidental duplicates', () => {
  const root = fixture();
  saveMailSettings(root, { recipients: ['a@x.com'], enabled: false });
  assert.equal(enqueueMail(root, admin, 'saveMileage'), undefined);
  const id = enqueueMail(root, admin, 'sendWorkbook');
  assert.ok(id);
  Object.assign(root._mail.jobs[id], { status: 'sending', startedAt: new Date().toISOString() });
  assert.throws(() => prepareMailRetry(root, { id, confirmUncertain: true }));
  root._mail.jobs[id].startedAt = '2000-01-01';
  assert.throws(() => prepareMailRetry(root, { id }));
  prepareMailRetry(root, { id, confirmUncertain: true });
  assert.equal(root._mail.jobs[id].status, 'pending');
});

test('API commits mileage before delivery and never returns full snapshots to normal members', async () => {
  const db = database();
  let calls = 0;
  const handler = createHandler({ load: async () => db.get(), transact: db.transact, env, send: async (message) => { calls++; assert.equal(Object.values(db.get().mileageRecords).length, 2); return { accepted: message.bcc }; } });
  let response;
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(body) { response = { code: this.code, body }; } };
  await handler({ method: 'POST', headers: { 'content-type': 'application/json', 'x-smile-request': '1', cookie: `__Host-smile_session=${signSession('admin', admin.credential, env.SESSION_SECRET)}` }, body: { action: 'saveMileage', input: { form: { memberId: 'a', type: 'earn', volume: '3', issue: '6', paperTitle: '다른 논문', note: '' } } } }, res);
  assert.equal(response.code, 200);
  assert.equal(calls, 1);
  assert.match(response.body.mailNotice, /발송했습니다/);
  assert.equal(response.body.data.mailDeliveries[0].status, 'sent');
  assert.equal(response.body.mailJobId, undefined);
});
