/**
 * 創星季獎勵點數自動發放
 * 條件：管理員已確認名次並開放（released）＋ 已到公布結果時間（12/16 00:00）。
 * 金額依競賽辦法「柒、活動獎項」由伺服器計算；每筆獎勵以 grantId 冪等，不會重複入帳。
 * 現金與實體好禮不在此發放，仍由主辦單位人工處理。
 */
import {
  computeAllCertificates,
  getCertificateReleaseState,
  CERTIFICATE_OPEN_AT,
  getServiceFirestore,
  autoPublishWithDefaultIfNeeded,
  grantStarBadgesOnPublish,
  type CompetitionCertificate,
} from './competitionService';
import { grantCompetitionRewardPoints } from './pointsLedger';
import { sendCompetitionNotifications, sendResultsSummaryToOffice } from './competitionNotify';

export interface RewardGrant {
  grantId: string;
  userId: string;
  recipientName: string;
  kindLabel: string;
  rewardKind: string;
  points: number;
  expiresDays: number;
  detail?: string;
  certNo?: string;
  status?: 'granted' | 'pending' | 'no_user' | 'failed';
  grantedAt?: string;
  error?: string;
}

const POINTS: Record<string, { points: number; days: number; label: string }> = {
  champion: { points: 8000, days: 180, label: '冠軍' },
  runner_up: { points: 3200, days: 180, label: '亞軍' },
  third: { points: 1600, days: 180, label: '季軍' },
  pain_point_adoption_top3: { points: 1200, days: 60, label: '痛點採用好禮（前 1～3 名採用）' },
  pain_point_adoption_top10: { points: 400, days: 60, label: '痛點採用好禮（前 4～10 名採用）' },
  pain_point_submit: { points: 200, days: 60, label: '痛點提出獎' },
  ambassador: { points: 300, days: 60, label: '推廣大使推薦獎' },
};

export function rewardsOpenNow(state: { released: boolean }): boolean {
  return Boolean(state.released) && Date.now() >= new Date(CERTIFICATE_OPEN_AT).getTime();
}

async function fsOrThrow() {
  const svc = await getServiceFirestore();
  if (!svc) throw new Error('伺服器沒有管理權限（FIREBASE_SERVICE_ACCOUNT），無法發放點數');
  return svc.fs;
}

/** 依名次、痛點與推廣大使紀錄計算應發放的點數（不含現金與好禮） */
export async function computeRewardGrants(certs?: CompetitionCertificate[]): Promise<RewardGrant[]> {
  // 注意：發放時一律不帶預覽名次，只依已確認的名次計算
  const all = certs || (await computeAllCertificates());
  const grants: RewardGrant[] = [];
  for (const c of all) {
    if (c.kind !== 'award' || !c.awardKey) continue;
    const meta = POINTS[c.awardKey];
    if (!meta) continue;
    grants.push({
      grantId: `cert:${c.certNo}`,
      userId: c.userId,
      recipientName: c.recipientName,
      kindLabel: meta.label,
      rewardKind: c.awardKey,
      points: meta.points,
      expiresDays: meta.days,
      detail: c.proposalTitle,
      certNo: c.certNo,
    });
  }

  // 推廣大使：每成功推薦 1 案審核通過得 300 點
  try {
    const fs = await fsOrThrow();
    const [refSnap, acctSnap, propSnap] = await Promise.all([
      fs.collection('competition_ambassador_referrals').get(),
      fs.collection('competition_accounts').get(),
      fs.collection('competition_proposals').get(),
    ]);
    const ownerByCode = new Map<string, { userId: string; name?: string }>();
    acctSnap.forEach((d: any) => {
      const a = d.data() || {};
      const code = String(a.referralCode || '').trim().toUpperCase();
      if (code) ownerByCode.set(code, { userId: String(a.userId || d.id), name: a.displayName || a.name });
    });
    const propById = new Map<string, any>();
    propSnap.forEach((d: any) => propById.set(String(d.data()?.id || d.id), d.data()));
    const nameByUser = new Map(all.map((c) => [c.userId, c.recipientName]));
    const seen = new Set<string>();
    refSnap.forEach((d: any) => {
      const r = d.data() || {};
      const owner = ownerByCode.get(String(r.ambassadorCode || '').trim().toUpperCase());
      const prop = propById.get(String(r.proposalId || ''));
      // 只計「解方提案」審核通過者，不含單純痛點提出
      if (!owner || !prop || prop.status !== 'approved' || prop.stage !== 'solution') return;
      if (owner.userId === prop.authorId) return; // 不可推薦自己的提案
      const dedupe = `${owner.userId}:${r.proposalId}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      grants.push({
        grantId: `ambassador:${dedupe}`,
        userId: owner.userId,
        recipientName: nameByUser.get(owner.userId) || owner.name || '推廣大使',
        kindLabel: POINTS.ambassador.label,
        rewardKind: 'ambassador',
        points: POINTS.ambassador.points,
        expiresDays: POINTS.ambassador.days,
        detail: `推薦提案：${prop.title || r.proposalId}`,
      });
    });
  } catch (e) {
    console.warn('[competitionRewards] ambassador referrals skipped:', (e as any)?.message);
  }
  return grants;
}

/** 讀取各筆獎勵的發放狀態 */
export async function attachGrantStatus(grants: RewardGrant[]): Promise<RewardGrant[]> {
  try {
    const fs = await fsOrThrow();
    const snap = await fs.collection('competition_reward_grants').get();
    const byId = new Map<string, any>();
    snap.forEach((d: any) => byId.set(String(d.data()?.grantId || ''), d.data()));
    return grants.map((g) => {
      const s = byId.get(g.grantId);
      return s ? { ...g, status: s.status, grantedAt: s.grantedAt, error: s.error } : { ...g, status: 'pending' };
    });
  } catch {
    return grants.map((g) => ({ ...g, status: 'pending' }));
  }
}

let running: Promise<any> | null = null;
let lastAutoRun = 0;

/** 發放全部尚未入帳的獎勵點數（冪等，可重複執行） */
export async function distributeCompetitionRewards(trigger: string): Promise<{ granted: number; already: number; noUser: number; failed: number; skipped?: string; notify?: any; report?: any }> {
  const state = await getCertificateReleaseState();
  if (!rewardsOpenNow(state)) return { granted: 0, already: 0, noUser: 0, failed: 0, skipped: '尚未確認名次或未到公布時間' };
  if (running) return running;
  running = (async () => {
    const fs = await fsOrThrow();
    const grants = await computeRewardGrants();
    let granted = 0, already = 0, noUser = 0, failed = 0;
    const openMs = Math.max(new Date(CERTIFICATE_OPEN_AT).getTime(), state.releasedAt ? new Date(state.releasedAt).getTime() : 0);
    for (const g of grants) {
      const docId = Buffer.from(g.grantId).toString('base64url').slice(0, 300);
      const ref = fs.collection('competition_reward_grants').doc(docId);
      try {
        const prev = await ref.get();
        if (prev.exists && prev.data()?.status === 'granted') { already++; continue; }
        const expiresAt = new Date(openMs + g.expiresDays * 86400000).toISOString();
        const r = await grantCompetitionRewardPoints({
          grantId: g.grantId,
          userId: g.userId,
          amount: g.points,
          rewardKind: g.rewardKind,
          note: `創星季 2026 ${g.kindLabel}：${g.points.toLocaleString()} 點（效期 ${g.expiresDays} 日）${g.detail ? '｜' + g.detail : ''}`,
          expiresAt,
        });
        const now = new Date().toISOString();
        if (r.granted || r.reason === 'already') {
          r.granted ? granted++ : already++;
          await ref.set({ grantId: g.grantId, userId: g.userId, userDocId: r.userDocId || null, rewardKind: g.rewardKind, points: g.points, expiresAt, status: 'granted', grantedAt: now, trigger }, { merge: true });
        } else {
          noUser++;
          await ref.set({ grantId: g.grantId, userId: g.userId, rewardKind: g.rewardKind, points: g.points, status: 'no_user', checkedAt: now, trigger }, { merge: true });
        }
      } catch (e: any) {
        failed++;
        try {
          await ref.set({ grantId: g.grantId, userId: g.userId, rewardKind: g.rewardKind, points: g.points, status: 'failed', error: String(e?.message || e), checkedAt: new Date().toISOString(), trigger }, { merge: true });
        } catch {}
      }
    }
    // 公布時才授予前十名「創之星」徽章
    try {
      await grantStarBadgesOnPublish();
    } catch (e: any) {
      console.warn('[competitionRewards] grant badges failed:', e?.message);
    }
    // 完整結果與名單寄送至主辦單位信箱（只寄一次）
    let report: any = null;
    try {
      report = await sendResultsSummaryToOffice({ grants: await attachGrantStatus(grants), trigger });
    } catch (e: any) {
      report = { sent: false, reason: String(e?.message || e) };
    }
    // 點數入帳後同步寄送結果通知信（已寄過者不重寄）
    let notify: any = null;
    try {
      notify = await sendCompetitionNotifications({ grants: await attachGrantStatus(grants), trigger, deadlineMs: 25_000 });
    } catch (e: any) {
      notify = { error: String(e?.message || e) };
    }
    try {
      await fs.collection('competition_settings').doc('certificates').set(
        { rewardsLastRunAt: new Date().toISOString(), rewardsLastResult: { granted, already, noUser, failed, trigger }, notifyLastResult: notify, resultsReportLast: report },
        { merge: true }
      );
    } catch {}
    return { granted, already, noUser, failed, notify, report };
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

/**
 * 公布時間到後自動發放：由參賽者查詢證明、管理員後台與排程（Vercel Cron）觸發。
 * 同一個伺服器實例每 5 分鐘最多檢查一次；全部入帳完成後不再重跑（管理員可手動重新發放）。
 */
export async function maybeAutoDistributeRewards(trigger = 'auto'): Promise<void> {
  const now = Date.now();
  if (now < new Date(CERTIFICATE_OPEN_AT).getTime()) return;
  if (now - lastAutoRun < 5 * 60 * 1000) return;
  lastAutoRun = now;
  try {
    // 公布時間到且管理員未更動：套用預設名次並自動公布
    try {
      await autoPublishWithDefaultIfNeeded();
    } catch (e: any) {
      console.warn('[competitionRewards] auto publish failed:', e?.message);
    }
    const state: any = await getCertificateReleaseState();
    if (!rewardsOpenNow(state)) return;
    const fs = await fsOrThrow();
    const snap = await fs.collection('competition_settings').doc('certificates').get();
    const d = snap.exists ? snap.data() : {};
    const last = d?.rewardsLastResult;
    const doneAfterRelease = d?.rewardsLastRunAt && state.releasedAt && d.rewardsLastRunAt > state.releasedAt;
    const notifyDone = d?.notifyLastResult && !d.notifyLastResult.failed && !d.notifyLastResult.error && !d.notifyLastResult.skipped && !d.notifyLastResult.remaining;
    if (doneAfterRelease && notifyDone && last && !last.failed && !last.noUser && (d.rewardsLastRunAt || '') > (d.rewardsInvalidatedAt || '')) return;
    await distributeCompetitionRewards(trigger);
  } catch (e: any) {
    console.warn('[competitionRewards] auto distribute failed:', e?.message);
  }
}
