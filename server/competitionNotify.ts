/**
 * 創星季結果公布通知信
 * - 公布結果（管理員已確認名次＋到達公布時間）時，寄送通知給每位參賽者與獲獎者
 * - 若管理員事先產生了證書圖檔，信中附上該收件人的參賽證明／獎狀
 * - 無法寄送（未設定寄信服務、找不到信箱、寄送失敗）時，後台提供可複製文案與寄送連結（mailto）
 * 收件信箱一律由伺服器依會員資料判定，前端無法指定收件人。
 */
import { computeAllCertificates, getServiceFirestore, CERTIFICATE_OPEN_AT, type CompetitionCertificate } from './competitionService';
import { escapeHtml, getSiteUrl, isMailerConfigured, renderLayout, sendMail } from './mailer';
import type { RewardGrant } from './competitionRewards';

export interface NotifyItem {
  userId: string;
  name: string;
  email: string | null;
  certificates: Array<{ certNo: string; title: string; kind: string }>;
  points: number;
  subject: string;
  text: string;
  mailto: string | null;
  attachmentsReady: number;
  status: 'sent' | 'pending' | 'no_email' | 'not_configured' | 'failed';
  sentAt?: string;
  error?: string;
  manual?: boolean;
}

const FILES_COL = 'competition_certificate_files';
const LOG_COL = 'competition_notify_log';
const MAX_FILE_B64 = 950_000;

async function fsOrThrow() {
  const svc = await getServiceFirestore();
  if (!svc) throw new Error('伺服器沒有管理權限（FIREBASE_SERVICE_ACCOUNT）');
  return svc.fs;
}

const isEmail = (v: any) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

async function lookupEmail(fs: any, userId: string, regs: Map<string, any>): Promise<string | null> {
  const r = regs.get(userId);
  if (isEmail(r?.leaderEmail)) return r.leaderEmail.trim();
  try {
    const p = await fs.collection('user_private').doc(userId).get();
    if (p.exists && isEmail(p.data()?.email)) return p.data().email.trim();
  } catch {}
  try {
    const u = await fs.collection('users').doc(userId).get();
    if (u.exists && isEmail(u.data()?.email)) return u.data().email.trim();
    const byAuth = await fs.collection('users').where('authUid', '==', userId).limit(1).get();
    if (!byAuth.empty) {
      const id = byAuth.docs[0].id;
      const p2 = await fs.collection('user_private').doc(id).get();
      if (p2.exists && isEmail(p2.data()?.email)) return p2.data().email.trim();
      if (isEmail(byAuth.docs[0].data()?.email)) return byAuth.docs[0].data().email.trim();
    }
  } catch {}
  return null;
}

function buildMessage(name: string, certs: CompetitionCertificate[], points: number, attachCount: number) {
  const site = getSiteUrl();
  const awards = certs.filter((c) => c.kind === 'award');
  const CASH: Record<string, number> = { champion: 20000, runner_up: 6000, third: 3000 };
  const cashAwards = awards.filter((c) => c.awardKey && CASH[c.awardKey]);
  const hasTop3 = cashAwards.length > 0;
  const cashLines = cashAwards.map((c) => `・${c.title}${c.proposalTitle ? `（${c.proposalTitle}）` : ''}：現金 NT$${CASH[c.awardKey!].toLocaleString()}`);
  const bankLines = [
    '【領取現金獎金】',
    ...cashLines,
    '請於收到本通知的一周內回傳您的金融收款帳戶資訊至本郵箱，逾期視同放棄。',
    '需提供資料：',
    '1. 領獎人姓名（須與帳戶戶名相同）',
    '2. 銀行名稱與分行',
    '3. 帳號',
    '4. 存摺封面影本',
    '5. 身分證正反面影本（依法開立所得稅扣繳憑單使用）',
    '※ 依競賽辦法，獎金以新台幣匯入中華民國（臺灣）境內金融機構或郵局帳戶，不支援境外帳戶；相關所得稅依法辦理扣繳。',
  ];
  const subject = awards.length
    ? '【IdeaX 創星季】競賽結果公布｜恭喜獲獎，獎狀與參賽證明已開放下載'
    : '【IdeaX 創星季】競賽結果公布｜您的參賽證明已開放下載';
  const certLines = certs.map((c) =>
    c.kind === 'award' ? `・獎狀：${c.title}${c.proposalTitle ? `（${c.proposalTitle}）` : ''}` : '・參賽證明'
  );
  const lines = [
    `${name} 您好：`,
    '',
    `感謝您參加「IdeaX 創點子・創星季 2026」創新競賽。競賽結果已正式公布${awards.length ? '，恭喜您獲獎！' : '。'}`,
    '',
    '您的證明文件：',
    ...certLines,
    '',
    ...(points > 0 ? [`競賽點數獎勵共 ${points.toLocaleString()} 點已入帳至您的 IdeaX 平台帳戶。`, ''] : []),
    ...(hasTop3 ? [...bankLines, ''] : []),
    attachCount > 0
      ? `本信已附上您的證明文件圖檔；也可隨時登入 ${site} → 創星季 → 個人選單「參賽證明與獎狀」下載。`
      : `請登入 ${site} → 創星季 → 個人選單「參賽證明與獎狀」下載。`,
    '',
    '如有任何問題，歡迎直接回覆此信。',
    '',
    'IdeaX 創點子團隊',
    site,
  ];
  const text = lines.join('\n');
  const html = renderLayout({
    preheader: awards.length ? '恭喜獲獎！獎狀與參賽證明已開放下載' : '您的參賽證明已開放下載',
    heading: awards.length ? '🏆 創星季競賽結果公布：恭喜獲獎' : '創星季競賽結果公布',
    bodyHtml: `<p style="margin:0 0 10px 0;">${escapeHtml(name)} 您好：</p>
      <p style="margin:0 0 10px 0;">感謝您參加「IdeaX 創點子・創星季 2026」創新競賽。競賽結果已正式公布${awards.length ? '，<b>恭喜您獲獎！</b>' : '。'}</p>
      <div style="margin:14px 0;padding:14px 16px;border-radius:14px;background:#FFF8E6;border:1px solid #F5DFA0;">
        <p style="margin:0 0 6px 0;font-weight:800;color:#7A5C22;">您的證明文件</p>
        <p style="margin:0;color:#3F3A30;">${certLines.map(escapeHtml).join('<br>')}</p>
      </div>
      ${points > 0 ? `<p style="margin:0 0 10px 0;">競賽點數獎勵共 <b>${points.toLocaleString()} 點</b> 已入帳至您的 IdeaX 平台帳戶。</p>` : ''}
      ${
        hasTop3
          ? `<div style="margin:14px 0;padding:14px 16px;border-radius:14px;background:#ECFDF5;border:1px solid #A7F3D0;">
          <p style="margin:0 0 6px 0;font-weight:800;color:#065F46;">領取現金獎金</p>
          <p style="margin:0 0 8px 0;font-weight:800;color:#B91C1C;">請於收到本通知的一周內回傳您的金融收款帳戶資訊至本郵箱，逾期視同放棄。</p>
          <p style="margin:0 0 8px 0;color:#047857;">${cashLines.map(escapeHtml).join('<br>')}</p>
          <p style="margin:0;color:#3F3A30;">1. 領獎人姓名（須與帳戶戶名相同）<br>2. 銀行名稱與分行<br>3. 帳號<br>4. 存摺封面影本<br>5. 身分證正反面影本（依法開立所得稅扣繳憑單使用）</p>
          <p style="margin:8px 0 0 0;font-size:13px;color:#6B6455;">依競賽辦法，獎金以新台幣匯入中華民國（臺灣）境內金融機構或郵局帳戶，不支援境外帳戶；相關所得稅依法辦理扣繳。</p>
        </div>`
          : ''
      }
      <p style="margin:0;">${attachCount > 0 ? '本信已附上您的證明文件圖檔；也可隨時' : '請'}登入網站，於創星季個人選單「參賽證明與獎狀」下載。</p>`,
    button: { label: '前往下載證明', url: `${site}/challenge` },
    footerNote: '如有任何問題，歡迎直接回覆此信。',
  });
  return { subject, text, html };
}

function mailtoLink(email: string | null, subject: string, text: string): string | null {
  if (!email) return null;
  return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
}

/** 依證書與點數獎勵整理每位收件人 */
async function collectRecipients(grants?: RewardGrant[]) {
  const fs = await fsOrThrow();
  const certs = await computeAllCertificates();
  const byUser = new Map<string, CompetitionCertificate[]>();
  certs.forEach((c) => byUser.set(c.userId, [...(byUser.get(c.userId) || []), c]));
  const pointsByUser = new Map<string, number>();
  (grants || []).forEach((g) => {
    if (g.status === 'granted' || g.status === undefined) pointsByUser.set(g.userId, (pointsByUser.get(g.userId) || 0) + g.points);
  });
  const regs = new Map<string, any>();
  try {
    const snap = await fs.collection('competition_participant_registrations').get();
    snap.forEach((d: any) => {
      const r = d.data() || {};
      regs.set(String(r.userId || d.id), r);
    });
  } catch {}
  return { fs, byUser, pointsByUser, regs };
}

async function loadAttachments(fs: any, certs: CompetitionCertificate[]) {
  const out: Array<{ filename: string; content: string }> = [];
  for (const c of certs) {
    try {
      const d = await fs.collection(FILES_COL).doc(c.certNo).get();
      const b64 = d.exists ? String(d.data()?.contentBase64 || '') : '';
      if (b64) out.push({ filename: `創星季_${c.kind === 'award' ? '獎狀_' + c.title : '參賽證明'}_${c.certNo}.jpg`, content: b64 });
    } catch {}
  }
  return out;
}

/** 後台用：列出每位收件人、信箱、寄送狀態、可複製文案與寄送連結 */
export async function buildNotifyItems(grants?: RewardGrant[]): Promise<NotifyItem[]> {
  const { fs, byUser, pointsByUser, regs } = await collectRecipients(grants);
  const logs = new Map<string, any>();
  try {
    const snap = await fs.collection(LOG_COL).get();
    snap.forEach((d: any) => logs.set(d.id, d.data()));
  } catch {}
  const fileIds = new Set<string>();
  try {
    const snap = await fs.collection(FILES_COL).select('certNo').get();
    snap.forEach((d: any) => fileIds.add(d.id));
  } catch {
    try {
      const snap = await fs.collection(FILES_COL).get();
      snap.forEach((d: any) => fileIds.add(d.id));
    } catch {}
  }
  const items: NotifyItem[] = [];
  for (const [userId, certs] of byUser) {
    const name = certs.find((c) => c.recipientName)?.recipientName || '參賽者';
    const email = await lookupEmail(fs, userId, regs);
    const attachmentsReady = certs.filter((c) => fileIds.has(c.certNo)).length;
    const points = pointsByUser.get(userId) || 0;
    const msg = buildMessage(name, certs, points, attachmentsReady);
    const log = logs.get(userId);
    items.push({
      userId,
      name,
      email,
      certificates: certs.map((c) => ({ certNo: c.certNo, title: c.title, kind: c.kind })),
      points,
      subject: msg.subject,
      text: msg.text,
      mailto: mailtoLink(email, msg.subject, msg.text),
      attachmentsReady,
      status: log?.status || (email ? (isMailerConfigured() ? 'pending' : 'not_configured') : 'no_email'),
      sentAt: log?.sentAt,
      error: log?.status === 'sent' ? undefined : log?.error,
      manual: Boolean(log?.manual),
    });
  }
  return items.sort((a, b) => (b.certificates.some((c) => c.kind === 'award') ? 1 : 0) - (a.certificates.some((c) => c.kind === 'award') ? 1 : 0));
}

/** 寄送通知：未寄過者才寄（force=true 時重寄指定對象） */
export async function sendCompetitionNotifications(opts: { grants?: RewardGrant[]; onlyUserId?: string; force?: boolean; trigger: string; deadlineMs?: number }) {
  const result = { sent: 0, already: 0, noEmail: 0, notConfigured: 0, failed: 0, remaining: 0 };
  // 伺服器單次請求有時間上限：超過期限就停下，未寄的下次接續（已寄出的不會重寄）
  const deadline = Date.now() + (opts.deadlineMs ?? 45_000);
  if (Date.now() < new Date(CERTIFICATE_OPEN_AT).getTime()) return { ...result, skipped: '尚未到公布時間' };
  const { fs, byUser, pointsByUser, regs } = await collectRecipients(opts.grants);
  for (const [userId, certs] of byUser) {
    if (opts.onlyUserId && userId !== opts.onlyUserId) continue;
    if (Date.now() > deadline) {
      result.remaining++;
      continue;
    }
    const logRef = fs.collection(LOG_COL).doc(userId);
    const now = new Date().toISOString();
    try {
      const prev = await logRef.get();
      if (prev.exists && prev.data()?.status === 'sent' && !opts.force) {
        result.already++;
        continue;
      }
      const email = await lookupEmail(fs, userId, regs);
      if (!email) {
        result.noEmail++;
        await logRef.set({ userId, status: 'no_email', checkedAt: now, trigger: opts.trigger }, { merge: true });
        continue;
      }
      if (!isMailerConfigured()) {
        result.notConfigured++;
        await logRef.set({ userId, status: 'not_configured', checkedAt: now, trigger: opts.trigger }, { merge: true });
        continue;
      }
      const name = certs.find((c) => c.recipientName)?.recipientName || '參賽者';
      const attachments = await loadAttachments(fs, certs);
      const msg = buildMessage(name, certs, pointsByUser.get(userId) || 0, attachments.length);
      const r = await sendMail({ to: email, subject: msg.subject, html: msg.html, text: msg.text, tag: 'competition_result', attachments, replyTo: process.env.MAIL_REPLY_TO || 'ideax.office@gmail.com' });
      await new Promise((res) => setTimeout(res, 550)); // 配合寄信服務每秒 2 封的速率限制
      if (r.ok) {
        result.sent++;
        await logRef.set({ userId, status: 'sent', sentAt: now, attachments: attachments.length, mailId: r.id || null, trigger: opts.trigger, error: null }, { merge: true });
      } else {
        result.failed++;
        await logRef.set({ userId, status: 'failed', error: r.error || 'unknown', checkedAt: now, trigger: opts.trigger }, { merge: true });
      }
    } catch (e: any) {
      result.failed++;
      try {
        await logRef.set({ userId, status: 'failed', error: String(e?.message || e), checkedAt: now, trigger: opts.trigger }, { merge: true });
      } catch {}
    }
  }
  return result;
}

let certNoCache: { at: number; set: Set<string> } | null = null;

/** 管理員上傳預先產生的證書圖檔（JPEG base64），供公布時附在通知信中 */
export async function saveCertificateFile(certNo: string, contentBase64: string): Promise<void> {
  const no = String(certNo || '').trim().toUpperCase();
  const b64 = String(contentBase64 || '').replace(/^data:image\/jpeg;base64,/, '');
  if (!/^ISS26-[PA]-[0-9A-F]{10}$/.test(no)) throw new Error('證書編號不正確');
  if (!b64.startsWith('/9j/')) throw new Error('只接受 JPEG 圖檔');
  if (b64.length > MAX_FILE_B64) throw new Error('圖檔過大');
  if (!certNoCache || Date.now() - certNoCache.at > 60_000) {
    certNoCache = { at: Date.now(), set: new Set((await computeAllCertificates()).map((c) => c.certNo)) };
  }
  if (!certNoCache.set.has(no)) throw new Error('查無此證書');
  const fs = await fsOrThrow();
  await fs.collection(FILES_COL).doc(no).set({ certNo: no, contentBase64: b64, contentType: 'image/jpeg', updatedAt: new Date().toISOString() });
}

/** 管理員手動標記：已用其他方式寄出（勾選）或取消標記 */
export async function markNotificationManually(adminUid: string, userId: string, sent: boolean): Promise<void> {
  if (!userId) throw new Error('缺少收件人');
  const fs = await fsOrThrow();
  const ref = fs.collection(LOG_COL).doc(String(userId));
  const now = new Date().toISOString();
  if (sent) {
    await ref.set({ userId, status: 'sent', manual: true, sentAt: now, markedBy: adminUid, error: null }, { merge: true });
  } else {
    await ref.set({ userId, status: 'pending', manual: false, sentAt: null, unmarkedBy: adminUid, unmarkedAt: now }, { merge: true });
  }
}
