import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { fail } from './security.js';
import { createWorkbook } from './workbook.js';

const defaultRecipients = ['kswa1997@gmail.com'];
const labels = { saveMileage: '마일리지 저장', deleteMileage: '마일리지 삭제', approveUsage: '사용 요청 승인', rejectUsage: '사용 요청 거부', updateProfile: '회원 정보 수정', approveSignup: '가입 승인', rejectSignup: '가입 거부', toggleSubAdmin: '부관리자 변경', forceWithdraw: '회원 탈퇴', deleteHistory: '기록 정리', resolvePassword: '비밀번호 요청 처리', updateAdminPassword: '관리자 정보 수정', mergeMembers: '계정 통합', sendWorkbook: '수동 발송' };
const sender = (env) => env.MAIL_USER || 'kswa1997@gmail.com';
export const mailConfigured = (env = process.env) => Boolean(env.MAIL_APP_PASSWORD?.trim());
export function mailState(root, env = process.env) {
  return { mailSettings: { recipients: root._mail?.recipients || defaultRecipients, enabled: root._mail?.enabled !== false, configured: mailConfigured(env), sender: sender(env) }, mailDeliveries: Object.values(root._mail?.jobs || {}).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30) };
}
export function saveMailSettings(root, input) {
  if (!Array.isArray(input.recipients) || input.recipients.some((value) => typeof value !== 'string')) fail(400, '수신 이메일을 입력해주세요.');
  const recipients = [...new Set(input.recipients.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim().toLowerCase()))];
  if (recipients.length < 1 || recipients.length > 3 || recipients.some((value) => value.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(value))) fail(400, '올바른 이메일을 1개 이상, 최대 3개까지 입력해주세요.');
  if (typeof input.enabled !== 'boolean') fail(400, '자동 발송 여부를 확인해주세요.');
  root._mail ||= {};
  root._mail.recipients = recipients;
  root._mail.enabled = input.enabled;
}
export function enqueueMail(root, actor, action) {
  if (!labels[action] || (action !== 'sendWorkbook' && root._mail?.enabled === false)) return undefined;
  root._mail ||= {};
  root._mail.jobs ||= {};
  const job = { id: randomUUID(), action, label: labels[action], actorName: actor.name, createdAt: new Date().toISOString(), status: 'pending', attempts: 0 };
  root._mail.jobs[job.id] = job;
  return job.id;
}
export function prepareMailRetry(root, input) {
  const job = root._mail?.jobs?.[input.id];
  if (!job) fail(404, '발송 기록을 찾을 수 없습니다.');
  if (job.status === 'sent' || job.status === 'partial') fail(409, '이미 발송된 메일입니다. 새 파일을 보내려면 최신 엑셀 발송을 선택해주세요.');
  if (job.status === 'sending' && Date.parse(job.startedAt) > Date.now() - 120000) fail(409, '메일 발송이 진행 중입니다. 잠시 후 확인해주세요.');
  if (['sending', 'unknown'].includes(job.status) && input.confirmUncertain !== true) fail(409, '이전 전송 결과가 확인되지 않았습니다. 중복 발송 가능성을 확인해주세요.');
  job.status = 'pending';
  return job.id;
}
export async function sendMail(message, env = process.env) {
  const transport = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: sender(env), pass: env.MAIL_APP_PASSWORD.replace(/\s/g, '') }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, logger: false, debug: false });
  try { return await transport.sendMail(message); } finally { transport.close(); }
}

export async function deliverMail(jobId, { transact, env = process.env, send = sendMail }) {
  let claimed;
  try {
    claimed = await transact((root) => {
      const job = root._mail?.jobs?.[jobId];
      if (!job || job.status !== 'pending') return null;
      const attemptId = randomUUID();
      Object.assign(job, { status: 'sending', attemptId, attempts: job.attempts + 1, startedAt: new Date().toISOString(), recipients: [...(root._mail.recipients || defaultRecipients)] });
      return { root, job: { ...job }, attemptId };
    });
    if (!claimed) return { status: 'skipped' };
    let update;
    if (!mailConfigured(env)) update = { status: 'failed', error: '메일 발송 설정이 필요합니다. Vercel에 MAIL_APP_PASSWORD를 등록해주세요.' };
    else {
      try {
        const generatedAt = new Date();
        const file = await createWorkbook(claimed.root, generatedAt);
        if (file.length > 18 * 1024 * 1024) throw new Error('ATTACHMENT_SIZE');
        const filename = `SmileAge-${generatedAt.toISOString().replace(/[:.]/g, '-')}.xlsx`;
        const result = await send({ from: { name: 'SmileAge of KSWA', address: sender(env) }, bcc: claimed.job.recipients, subject: `[SmileAge] ${claimed.job.label} · 최신 엑셀 백업`, text: `${claimed.job.actorName}님의 ${claimed.job.label} 후 최신 운영 데이터를 첨부합니다.\n기준 시각: ${generatedAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}\n발송 ID: ${jobId}\n개인정보가 포함된 파일이므로 학회 운영 목적으로 관리해주세요.`, messageId: `<${jobId}.${claimed.attemptId}@smile-kswa.vercel.app>`, attachments: [{ filename, content: file, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }] }, env);
        const accepted = (result.accepted || []).map(String);
        update = { status: accepted.length === claimed.job.recipients.length ? 'sent' : accepted.length ? 'partial' : 'failed', accepted, filename, generatedAt: generatedAt.toISOString(), finishedAt: new Date().toISOString(), error: accepted.length === claimed.job.recipients.length ? '' : '일부 또는 전체 수신 주소의 전송을 확인하지 못했습니다.' };
      } catch (error) {
        const uncertain = ['ETIMEDOUT', 'ESOCKET', 'ECONNRESET'].includes(error.code);
        update = { status: uncertain ? 'unknown' : 'failed', error: error.message === 'ATTACHMENT_SIZE' ? '첨부파일 용량이 메일 발송 한도를 초과했습니다.' : uncertain ? '전송 도중 연결이 종료되어 결과를 확인하지 못했습니다. 수신함을 확인한 뒤 재전송해주세요.' : '메일 발송에 실패했습니다. Gmail 앱 비밀번호와 수신 주소를 확인한 뒤 재전송해주세요.' };
      }
    }
    return await transact((root) => {
      const job = root._mail?.jobs?.[jobId];
      if (job?.attemptId === claimed.attemptId) Object.assign(job, update);
      return { status: update.status, ...mailState(root, env) };
    });
  } catch {
    return { status: 'unknown', error: '데이터는 저장됐지만 메일 전송 결과를 확인하지 못했습니다. 발송 이력을 확인해주세요.' };
  }
}
