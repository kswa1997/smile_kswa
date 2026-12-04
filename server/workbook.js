import ExcelJS from 'exceljs';
import { redact } from './security.js';

const rows = (root, key) => Object.values(root[key] || {}).filter((item) => item && typeof item === 'object');
const numeric = (value) => Number(value || 0);
export async function createWorkbook(root, generatedAt = new Date()) {
  const safe = redact(root);
  const book = new ExcelJS.Workbook();
  book.creator = 'SmileAge: Smile of KSWA';
  book.created = generatedAt;
  function sheet(name, columns, data) {
    const page = book.addWorksheet(name);
    page.addRow(columns);
    for (const row of data) page.addRow(row.map((value) => value == null ? '' : value));
    page.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    page.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F7194' } };
    page.views = [{ state: 'frozen', ySplit: 1 }];
    page.columns.forEach((column) => { column.width = 24; });
    page.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  }
  const records = rows(safe, 'mileageRecords');
  sheet('회원 및 잔액', ['회원 ID', '이름', '소속', '전화번호', '권한', '적립', '사용', '차감', '잔여', '가입일'], rows(safe, 'members').sort((a, b) => String(a.name).localeCompare(String(b.name), 'ko')).map((member) => {
    const own = records.filter((record) => record.memberId === member.id);
    const total = (type) => own.filter((record) => record.type === type).reduce((sum, record) => sum + numeric(record.amount), 0);
    const earned = total('earn'), used = total('use'), deducted = total('deduct');
    return [member.id, member.name, member.affiliation, member.phone, member.role, earned, used, deducted, earned - used - deducted, member.joinedAt];
  }));
  sheet('마일리지', ['기록 ID', '회원 ID', '이름', '소속', '전화번호', '구분', '금액', '권', '호', '논문 제목', '메모', '입력자', '등록일', '수정일', '원래 회원 ID'], records.map((r) => [r.id, r.memberId, r.memberName, r.memberAffiliation, r.memberPhone, r.type, numeric(r.amount), r.volume, r.issue, r.paperTitle, r.note, r.editorName, r.createdAt, r.updatedAt, r.originalMemberId]));
  sheet('가입신청', ['ID', '이름', '소속', '전화번호', '상태', '동의 여부', '동의일', '신청일', '처리일'], rows(safe, 'signupRequests').map((r) => [r.id, r.name, r.affiliation, r.phone, r.status, r.privacyConsent === true, r.privacyConsentAt, r.requestedAt, r.reviewedAt]));
  sheet('사용요청', ['ID', '회원 ID', '이름', '소속', '전화번호', '금액', '상태', '내용', '요청일', '처리일'], rows(safe, 'usageRequests').map((r) => [r.id, r.memberId, r.memberName, r.memberAffiliation, r.memberPhone, numeric(r.amount), r.status, r.note, r.createdAt, r.reviewedAt]));
  sheet('비번요청', ['ID', '회원 ID', '이름', '전화번호', '상태', '메시지', '요청일', '처리일'], rows(safe, 'pwRequests').map((r) => [r.id, r.memberId, r.name, r.phone, r.status, r.message, r.createdAt, r.resolvedAt]));
  sheet('탈퇴이력', ['ID', '회원 ID', '이름', '소속', '전화번호', '일시', '처리자'], rows(safe, 'withdrawals').map((r) => [r.id, r.memberId, r.name, r.affiliation, r.phone, r.withdrawnAt, r.withdrawnBy]));
  sheet('삭제이유', ['ID', '구분', '건수', '이유', '삭제자', '삭제일'], rows(safe, 'deletionLogs').map((r) => [r.id, r.label, r.count, r.reason, r.deletedBy, r.deletedAt]));
  const merges = rows(safe, 'accountMerges');
  sheet('계정통합', ['ID', '대표 ID', '대표 이름', '중복 ID', '중복 이름', '소속', '전화번호', '통합 이유', '통합일', '적립', '사용', '차감', '잔여'], merges.flatMap((r) => r.sources.map((source) => [r.id, r.targetId, r.target.name, source.id, source.name, source.affiliation, source.phone, r.reason, r.mergedAt, r.total.earned, r.total.used, r.total.deducted, r.total.balance])));
  sheet('통합전 마일리지', ['통합 ID', '기록 ID', '원본 회원 ID', '이름', '구분', '금액', '권', '호', '논문 제목', '메모', '등록일'], merges.flatMap((r) => r.originalRecords.mileageRecords.map((record) => [r.id, record.id, record.memberId, record.memberName, record.type, numeric(record.amount), record.volume, record.issue, record.paperTitle, record.note, record.createdAt])));
  sheet('백업정보', ['생성 시각', '기준'], [[generatedAt.toISOString(), '발송 시점의 최신 저장 데이터. 비밀번호·인증키 제외.']]);
  return Buffer.from(await book.xlsx.writeBuffer());
}
