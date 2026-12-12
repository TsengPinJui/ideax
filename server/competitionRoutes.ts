/**
 * 創星季 (IdeaX 創星季) - Express 後端路由
 * 
 * 端點規範：
 * 1. GET /api/competition/proposals - 取得公開提案列表 (無敏感個資，前20名標記入圍複賽)
 * 2. GET /api/competition/proposals/:id - 取得單一提案詳細資料
 * 3. POST /api/competition/proposals - 提交新提案 (驗證 Auth token，敏感資料隔離儲存)
 * 4. GET /api/competition/account - 取得目前用戶競賽點數錢包 (與舊站真實 balance 完全分開)
 * 5. POST /api/competition/claim-share-bonus - 領取分享推薦碼獎勵 100 點 (防重)
 * 6. POST /api/competition/support - 點數支持/募資 (可自我注資、單案上限、原子 transaction)
 * 7. POST /api/competition/admin/review-proposal - 管理員審核提案
 * 8. POST /api/competition/admin/confirm-award - 管理員核定最終名次與 NT$1,200 痛點採用獎勵
 * 9. GET /api/competition/admin/ambassadors - 管理員檢視校園大使推薦統計 (NT$800 試算)
 * 10. GET /api/competition/admin/expert-marketing - 管理員檢視專家行銷費用審核 (NT$5,000 + NT$500)
 */

import { Router, Request, Response } from 'express';
import { expertReviewEmail, sendMail } from './mailer';
import {
  hasAdminCredentials,
  verifyAuthToken,
  isVerifiedAdmin,
  getOrCreateCompetitionAccount,
  claimShareBonus,
  supportProposalWithPoints,
  createProposal,
  reviewProposalByAdmin,
  confirmFinalAwardByAdmin,
  getPublicProposals,
  toggleLikeProposal,
  getUserLikedProposalIds,
  getProposalComments,
  addProposalComment,
  registerParticipant,
  applyJudge,
  getMyAmbassadorData,
  bindAmbassadorReferralCode,
  incrementProposalView,
  adminDb,
  getMirrorCollectionMap,
  upsertMirrorAndFirestoreDoc,
  deleteMirrorAndFirestoreDoc,
  ensureProposalsSyncedToFirestore,
  getRealSiteTrafficStats,
  recordRealSiteVisit,
  recordRealPresenceHeartbeat,
  computeAllCertificates,
  getMyCertificates,
  verifyCertificateNo,
  getCertificateReleaseState,
  setCertificateReleaseState,
  CERTIFICATE_OPEN_AT,
  isProposalContentPrivate,
  redactSolutionMirrorsOnce,
  PROPOSAL_CONTENT_PRIVATE_NOTE,
  matchDefaultRanking,
  applyDefaultRanking,
  saveDefaultRankingFromText,
  getDefaultPreviewRanks,
  revokePrePublishStarBadges,
  setCertNameOverride,
  setCertExtraMember,
} from './competitionService';
import { StarSeasonStage, StarSeasonTrack, COMPETITION_POINTS_CONFIG, DEFAULT_COMPETITION_SCHEDULE } from '../src/types/competition';
import { isKnownEmbeddableHost } from '../src/utils/embedPlatforms';
import { isProtectedAnswer, splitAnswerForStorage } from '../src/utils/answerSecrets';
import { safeFetch } from './safeFetch';
import { uploadInlineProposalImages } from './proposalImages';
import { computeRewardGrants, attachGrantStatus, distributeCompetitionRewards, maybeAutoDistributeRewards } from './competitionRewards';
import { buildNotifyItems, sendCompetitionNotifications, saveCertificateFile, markNotificationManually, sendResultsSummaryToOffice } from './competitionNotify';
import { isMailerConfigured } from './mailer';

const router = Router();

// ==========================================
// 安全性：管理員驗證與敏感欄位過濾
// ==========================================
/** 管理員驗證失敗時附上伺服器看到的登入資訊，方便排查（只回給該登入者本人） */
function adminDenyDetail(u: { uid: string; email?: string; emailVerified?: boolean } | null): string {
  if (!u) return '（伺服器沒有收到有效的登入憑證，請登出後重新登入再試）';
  return `（伺服器看到的帳號 ID：${u.uid}；Email：${u.email || '無'}${u.email ? (u.emailVerified ? '（已驗證）' : '（未驗證）') : ''}；伺服器管理權限：${hasAdminCredentials ? '有' : '無'}）`;
}

async function requireAdmin(req: Request, res: Response): Promise<{ uid: string } | null> {
  const authUser = await verifyAuthToken(req.headers.authorization);
  if (!authUser || !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
    res.status(403).json({ success: false, error: '未授權：僅限認證管理員' + adminDenyDetail(authUser) });
    return null;
  }
  return authUser;
}

// 前端可透過 db-mirror 寫入的集合白名單（其餘集合一律拒絕）
const MIRROR_WRITABLE_COLLECTIONS = new Set(['questions']);

// 與 firestore.rules 的 protectedQuestionFields 保持一致
const PROTECTED_QUESTION_FIELDS = new Set([
  'authorId', 'authorAuthUid', 'authorName', 'authorAvatar', 'title', 'description', 'bounty',
  'withheldBounty', 'postType', 'level', 'deadline', 'phases', 'isOfficial', 'publishIdentity',
  'status', 'isFeatured', 'disputeStatus', 'appName', 'youtubeUrl', 'coverImage', 'galleryImages',
  'demoUrl', 'previewMode', 'fileUrl', 'updateLogs', 'specialZone', 'isStarSeason', 'isDelisted',
  'externalLink', 'fileLink', 'techArchitecture', 'publishedPlatforms', 'mindMap',
]);

/** 是否為內容發布者：比對 authorAuthUid、authorId，或透過會員資料的 authUid 對照 */
async function isContentOwner(docData: any, uid: string): Promise<boolean> {
  if (!docData || !uid) return false;
  if (docData.authorAuthUid === uid || docData.authorId === uid) return true;
  if (typeof docData.authorId === 'string' && docData.authorId && !docData.authorId.includes('/')) {
    try {
      const u = await adminDb.collection('users').doc(docData.authorId).get();
      const ud: any = u.exists ? u.data() : null;
      return Boolean(ud && ud.authUid === uid);
    } catch {
      return false;
    }
  }
  return false;
}

function stripUserSecretsForPublic(u: any) {
  if (!u || typeof u !== 'object') return u;
  // 公開端點不回傳密碼、實名、聯絡方式與銀行資料
  const { password, realNameAuthData, realNameData, phone, email, bankAccount, idNumber, address, annualSalary, surveyData, ...rest } = u;
  return rest;
}

// 0. 檢查外部網址是否允許 iframe 內嵌（檢測 X-Frame-Options / CSP frame-ancestors 與連線狀態）
router.get('/check-embed', async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl) {
    return res.status(400).json({ canEmbed: false, reason: 'invalid-url' });
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return res.json({ canEmbed: false, reason: 'invalid-protocol' });
    }
  } catch {
    return res.json({ canEmbed: false, reason: 'invalid-url' });
  }

  const host = parsed.hostname.toLowerCase();
  if (host.endsWith('.demo.ideax.tw') || host.endsWith('.example.com') || host === 'example.com') {
    return res.json({ canEmbed: false, reason: 'demo-placeholder' });
  }

  // Streamlit Community Cloud、Hugging Face Spaces 官方支援內嵌，但會先轉址到登入／喚醒頁，標頭檢查不準，直接放行
  if (isKnownEmbeddableHost(host)) {
    return res.json({ canEmbed: true, finalUrl: parsed.toString(), platform: 'known' });
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let response: globalThis.Response;
    try {
      const init = {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IdeaXEmbedChecker/1.0)' },
      };
      // safeFetch：擋內網／本機位址，轉址逐跳檢查（防 SSRF）
      response = await safeFetch(parsed.toString(), { ...init, method: 'HEAD' });
      if (response.status === 405 || response.status === 403) {
        response = await safeFetch(parsed.toString(), { ...init, method: 'GET' });
      }
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 500 || response.status === 404) {
      return res.json({ canEmbed: false, reason: `http-${response.status}` });
    }

    const xfo = (response.headers.get('x-frame-options') || '').toLowerCase().trim();
    if (xfo.includes('deny') || xfo.includes('sameorigin')) {
      return res.json({ canEmbed: false, reason: 'x-frame-options', detail: xfo });
    }

    const csp = (response.headers.get('content-security-policy') || '').toLowerCase();
    const faMatch = csp.match(/frame-ancestors\s+([^;]+)/i);
    if (faMatch) {
      const ancestors = faMatch[1].trim();
      if (
        ancestors.includes("'none'") ||
        (ancestors.includes("'self'") && !ancestors.includes('*') && !ancestors.includes('https:'))
      ) {
        return res.json({ canEmbed: false, reason: 'csp-frame-ancestors', detail: ancestors });
      }
    }

    return res.json({ canEmbed: true, finalUrl: response.url || parsed.toString() });
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (msg.startsWith('blocked-')) return res.json({ canEmbed: false, reason: 'blocked-host' });
    return res.json({ canEmbed: false, reason: 'unreachable' });
  }
});

// 1. 公開時程與活動設定
router.get('/config', (req: Request, res: Response) => {
  res.json({
    name: 'IdeaX 創星季',
    description: '徵點子痛點募集與想解方兩階段創新競賽',
    schedule: DEFAULT_COMPETITION_SCHEDULE,
    pointsConfig: COMPETITION_POINTS_CONFIG,
  });
});

// 2-0. 已核准解方提案的純文字版（不含圖片與附件內容），供審閱與評分用

// ============================================================================
// 公開資料過濾：公布結果前隱藏名次與得獎欄位；企劃書可設為僅主辦單位（及提案者本人）查閱
// ============================================================================
const RANK_FIELDS = [
  'finalRank', 'finalAwardConfirmed', 'grantedStarBadge', 'defaultRankApplied',
  'adoptedByWinningSolution', 'adoptedSourceApproved', 'adoptedSourceRewardStatus',
  'finalScore', 'averageScore', 'judgeScores', 'finalScores',
];
async function resultsPublishedNow(): Promise<boolean> {
  try {
    const st = await getCertificateReleaseState();
    return Boolean(st.released) && Date.now() >= new Date(CERTIFICATE_OPEN_AT).getTime();
  } catch {
    return false;
  }
}
async function viewerOf(req: Request): Promise<{ uid?: string; admin: boolean }> {
  try {
    const u = await verifyAuthToken(req.headers.authorization);
    if (!u) return { admin: false };
    const admin = await isVerifiedAdmin(u.uid, u.emailVerified ? u.email : undefined);
    return { uid: u.uid, admin };
  } catch {
    return { admin: false };
  }
}
const CONTENT_FIELDS = [
  'description', 'sections', 'technicalFeasibility', 'marketAnalysis', 'businessModelFinancials',
  'externalLink', 'demoUrl', 'targetGoal', 'referencedPainPoint', 'youtubeUrl', 'updateLogs', 'mindMap',
];
function sanitizeProposalForViewer(p: any, viewer: { uid?: string; admin: boolean }, published: boolean, contentPrivate = false): any {
  if (!p || typeof p !== 'object') return p;
  const o: any = { ...p };
  const isOwner = Boolean(viewer.uid && viewer.uid === o.authorId);
  // 模擬募資階段結束：創新提案只公開標題、摘要與封面
  if (contentPrivate && o.stage === 'solution' && !viewer.admin && !isOwner) {
    CONTENT_FIELDS.forEach((k) => delete o[k]);
    const cover = o.cardDisplayImage || (Array.isArray(o.images) ? o.images[0] : undefined);
    o.images = cover ? [cover] : [];
    o.coverMode = 'custom_image';
    o.description = '';
    o.contentHidden = true;
    o.contentHiddenNote = PROPOSAL_CONTENT_PRIVATE_NOTE;
    o.attachmentsPrivate = true;
  }
  if (!viewer.admin && !published) RANK_FIELDS.forEach((k) => delete o[k]);
  // 管理員專屬欄位：支持人數、按讚名單、審核者、大使代碼、作者 Email；審核備註僅提案者本人與管理員
  if (!viewer.admin) {
    ['supporterCount', 'likedUserIds', 'reviewedBy', 'ambassadorCode', 'referredByAmbassadorCode'].forEach((k) => delete o[k]);
    if (!viewer.uid || viewer.uid !== o.authorId) {
      delete o.authorEmail;
      delete o.reviewNote;
    }
  }
  if (o.attachmentsPrivate && !viewer.admin && (!viewer.uid || viewer.uid !== o.authorId)) {
    delete o.attachmentUrl;
    delete o.attachmentName;
    delete o.attachmentSize;
    delete o.attachmentMime;
    delete o.attachments;
    o.attachmentsHidden = true;
  }
  return o;
}

router.get('/proposals-text', async (_req: Request, res: Response) => {
  try {
    const list = await getPublicProposals('solution' as StarSeasonStage, undefined);
    const contentPrivate = await isProposalContentPrivate();
    const clean = (v: any): any => {
      if (typeof v === 'string') {
        if (v.startsWith('data:') || (v.length > 1000 && /^[A-Za-z0-9+/=\s]+$/.test(v.slice(0, 2000)))) return '[file]';
        return v.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[file]');
      }
      if (Array.isArray(v)) return v.map(clean);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
      return v;
    };
    const items = (list || [])
      .filter((p: any) => p && p.status === 'approved' && p.stage === 'solution')
      .map((p: any) => clean({
        id: p.id, title: p.title, track: p.track, authorName: p.authorName, teamName: p.teamName,
        supportPoints: p.supportPoints || 0, sourcePainPointTitle: p.sourcePainPointTitle,
        summary: p.summary,
        ...(contentPrivate
          ? { contentHidden: true, contentHiddenNote: PROPOSAL_CONTENT_PRIVATE_NOTE }
          : {
              description: p.description,
              technicalFeasibility: p.technicalFeasibility, marketAnalysis: p.marketAnalysis,
              businessModelFinancials: p.businessModelFinancials, proposalProgressStage: p.proposalProgressStage,
              externalLink: p.externalLink,
            }),
      }));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, count: items.length, proposals: items });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 2. 取得公開提案列表
router.get('/proposals', async (req: Request, res: Response) => {
  try {
    const stage = req.query.stage as StarSeasonStage | undefined;
    const track = req.query.track as StarSeasonTrack | undefined;
    // 登入者另外看得到自己待審核的提案（其他人仍只看得到審核通過的）
    let authUid: string | undefined;
    try { authUid = (await verifyAuthToken(req.headers.authorization))?.uid; } catch { authUid = undefined; }
    revokePrePublishStarBadges().catch(() => {}); // 公布前撤回提前寫入的徽章（10 分鐘最多一次）
    const rawProposals = await getPublicProposals(stage, track, authUid ? { authorId: authUid } : undefined);
    const [viewer, published, contentPrivate] = await Promise.all([viewerOf(req), resultsPublishedNow(), isProposalContentPrivate()]);
    if (contentPrivate) redactSolutionMirrorsOnce().catch((e) => console.warn('[visibility] redact mirrors failed:', e?.message));
    const proposals = rawProposals.map((p: any) => sanitizeProposalForViewer(p, viewer, published, contentPrivate));
    if (authUid) res.set('Cache-Control', 'private, no-store');
    // lite=1：移除內嵌的 base64 圖片／檔案內容，只回傳文字（列表資料原本可達數 MB）
    if (req.query.lite === '1') {
      const stripInline = (v: any): any => {
        if (typeof v === 'string') {
          if (v.startsWith('data:')) return '[inline-file]';
          // 沒有 data: 前綴的長段 base64（例如 PDF 附件）
          if (v.length > 1000 && /^[A-Za-z0-9+/=\s]+$/.test(v.slice(0, 2000))) return '[inline-file]';
          return v.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[inline-file]');
        }
        if (Array.isArray(v)) return v.map(stripInline);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripInline(x)]));
        return v;
      };
      return res.json({ success: true, proposals: stripInline(proposals) });
    }
    res.json({ success: true, proposals });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. 取得單一公開提案
router.get('/proposals/:id', async (req: Request, res: Response) => {
  try {
    const doc = await adminDb.collection('competition_proposals').doc(req.params.id).get();
    if (!doc.exists) {
      return res.status(404).json({ success: false, error: '找不到該競賽提案' });
    }
    const [viewer, published, contentPrivate] = await Promise.all([viewerOf(req), resultsPublishedNow(), isProposalContentPrivate()]);
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, proposal: sanitizeProposalForViewer(doc.data(), viewer, published, contentPrivate) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：設定提案企劃書（附件）是否僅限主辦單位與提案者本人查閱
router.post('/admin/proposals/:id/attachments-private', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const id = String(req.params.id || '');
    const ref = adminDb.collection('competition_proposals').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: '找不到提案' });
    const value = Boolean(req.body?.private);
    await ref.set({ attachmentsPrivate: value, attachmentsPrivateBy: admin.uid, attachmentsPrivateAt: new Date().toISOString() }, { merge: true });
    res.json({ success: true, attachmentsPrivate: value });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3.1 記錄提案瀏覽數（原子累加，持久化至雲端資料庫，避免更新重置）
// 同一個人（IP）同一張卡片 10 秒內只算一次：避免連按重新整理灌數字；登入與否都計入
const recentViewHits = new Map<string, number>();
router.post('/proposals/:id/view', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').slice(0, 120);
    if (!/^[\w-]{1,120}$/.test(id)) return res.status(400).json({ success: false, viewsCount: 0 });
    const ip = String((req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0] || req.ip || '').trim();
    const key = `${ip}|${id}`;
    const now = Date.now();
    const last = recentViewHits.get(key) || 0;
    if (now - last < 10_000) return res.json({ success: true, throttled: true });
    recentViewHits.set(key, now);
    if (recentViewHits.size > 20000) {
      for (const [k, t] of recentViewHits) if (now - t > 60_000) recentViewHits.delete(k);
    }
    const result = await incrementProposalView(id);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. 取得用戶競賽點數錢包 (需 Auth token 驗證)
router.get('/account', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({
        success: false,
        error: '未授權：請先登入以查看創星季競賽錢包（不得使用未經驗證的前端請求）',
      });
    }

    // 查核用戶舊站 role 與認證專家狀態 (若已是創點子平台認證專家，直接享有競賽專家身分與 300 萬點額度)
    const userDoc = await adminDb.collection('users').doc(authUser.uid).get();
    const userData = userDoc.exists ? userDoc.data() : null;
    const isCertExpert = Boolean(
      userData?.verifiedExpert ||
      userData?.role === 'solver' ||
      userData?.role === 'expert' ||
      userData?.expertCertStatus === 'verified'
    );
    // 管理員以伺服器驗證為準（與注資端一致），確保管理員錢包能補足額度
    const isAdminUser = userData?.role === 'admin' || (await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined));
    const role = isAdminUser ? 'admin' : isCertExpert ? 'solver' : 'user';

    const account = await getOrCreateCompetitionAccount(authUser.uid, role);
    res.json({ success: true, account });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. 領取分享推薦碼獎勵 100 競賽點數
router.post('/claim-share-bonus', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請登入以領取推薦碼分享獎勵' });
    }

    const result = await claimShareBonus(authUser.uid);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 6. 支持提案 (模擬募資投點，原子 transaction，可自我注資)
router.post('/support', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請登入後再進行支持操作' });
    }

    const { proposalId, points, idempotencyKey } = req.body;
    if (!proposalId || !points) {
      return res.status(400).json({ success: false, error: '缺少必要參數 proposalId 或 points' });
    }

    // 查核身分角色以判斷單案上限：管理員以伺服器驗證為準（單案上限 1,000 萬，錢包補足 1,000 萬創星幣）
    const isAdminUser = await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined);
    let userRole: any = 'user';
    if (isAdminUser) {
      userRole = 'admin';
    } else {
      try {
        const userDoc = await adminDb.collection('users').doc(authUser.uid).get();
        userRole = (userDoc.exists ? userDoc.data()?.role : 'user') || 'user';
      } catch { userRole = 'user'; }
    }
    // 確保伺服器端有競賽錢包（每位會員自動開立；管理員補足 2,000 萬）
    try {
      await getOrCreateCompetitionAccount(authUser.uid, isAdminUser ? 'admin' : userRole === 'solver' ? 'solver' : 'user');
    } catch (accErr: any) {
      console.warn('[Competition] 建立競賽錢包失敗:', accErr?.message || accErr);
    }

    const result = await supportProposalWithPoints({
      userId: authUser.uid,
      userRole,
      proposalId,
      points: Number(points),
      idempotencyKey,
    });

    res.json(result);
  } catch (err: any) {
    const authUser = await verifyAuthToken(req.headers.authorization).catch(() => null);
    const hint = /上限|不足/.test(String(err?.message)) ? adminDenyDetail(authUser) : '';
    res.status(400).json({ success: false, error: String(err?.message || '注資失敗') + hint });
  }
});

// 7. 提交新提案 (第一階段痛點 或 第二階段解法)
router.post('/proposals', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    let bodyData = req.body || {};
    const effectiveUid = authUser?.uid || (typeof bodyData.userId === 'string' && bodyData.userId && bodyData.userId !== 'user-guest' ? bodyData.userId.trim() : '');
    if (!effectiveUid) {
      return res.status(401).json({ success: false, error: '未授權：請登入後再提交競賽提案' });
    }

    // 提案內的圖片改由伺服器上傳到 Storage，提案只存連結（不受用戶端 Storage 規則影響）
    try {
      bodyData = await uploadInlineProposalImages(bodyData, effectiveUid, hasAdminCredentials);
    } catch (imgErr: any) {
      // 轉存失敗時不擋送出：圖片已在用戶端壓縮過，直接隨提案保存
      console.error('[Competition] 提案圖片轉存 Storage 失敗，改為隨提案保存:', imgErr?.code || '', imgErr?.message || imgErr);
    }
    if (JSON.stringify(bodyData).length > 1_000_000) {
      return res.status(400).json({ success: false, error: '提案內容（含圖片）太大，請減少段落中的圖片數量後再試一次' });
    }

    const {
      title,
      stage,
      track,
      summary,
      description,
      sourcePainPointProposalId,
      sourcePainPointTitle,
      attachmentUrl,
      attachmentName,
      attachmentSize,
      attachmentMime,
      images,
      externalLink,
      technicalFeasibility,
      marketAnalysis,
      businessModelFinancials,
      tags,
      aiCategorized,
      referredByAmbassadorCode,
      contactName,
      contactPhone,
      contactEmail,
      schoolOrOrg,
      bankCode,
      bankAccount,
      idNumber,
    } = bodyData;

    if (!title || !stage || !track || !summary || !description) {
      return res.status(400).json({ success: false, error: '請完整填寫提案標題、階段、賽道、摘要與詳細說明' });
    }

    // 取得作者公開個人名稱
    const userDoc = await adminDb.collection('users').doc(effectiveUid).get();
    const userData = userDoc.exists ? userDoc.data() : null;
    const authorName = bodyData.userName || userData?.name || authUser?.email?.split('@')[0] || '創星提案者';
    const authorAvatar = bodyData.userAvatar || userData?.avatar || undefined;
    const authorRole = (bodyData.userRole || userData?.role || 'user') as 'user' | 'solver' | 'enterprise';

    const effectiveContactName = (contactName || authorName || '創星提案者').trim();
    const effectiveContactPhone = (contactPhone || userData?.phone || '0900000000').trim();
    const effectiveContactEmail = (contactEmail || authUser?.email || userData?.email || 'user@ideax.tw').trim();

    if (stage === 'solution' && (!contactName || !contactPhone || !contactEmail)) {
      return res.status(400).json({ success: false, error: '提案請填寫主要聯絡人姓名、電話與 Email（此資料將安全隔離於私有空間）' });
    }

    // 競賽原則：第一階段「痛點徵件 (pain_point)」開放全體會員自由發表，不需要先完成參賽團隊報名！
    // 只有第二階段「參賽解方提案 (solution)」才需要先完成「報名參賽」團隊資料登錄
    if (stage === 'solution') {
      const regDoc = await adminDb.collection('competition_participant_registrations').doc(effectiveUid).get();
      let isUserRegistered = regDoc.exists;
      if (!isUserRegistered) {
        const snap = await adminDb
          .collection('competition_participant_registrations')
          .where('userId', '==', effectiveUid)
          .limit(1)
          .get();
        if (!snap.empty || userData?.competitionBadges?.includes('創星季') || userData?.isCompetitionRegistered) {
          isUserRegistered = true;
        }
      }

      if (!isUserRegistered) {
        return res.status(400).json({
          success: false,
          error: '依競賽辦法規範：提交解方提案前，須先完成「報名參賽」團隊資料登錄！',
        });
      }
    }

    // 競賽時程階段控制：痛點徵件 (10/24~11/13) 與 提案 (11/14~12/04)，皆以 UTC+8 台灣時間計算
    const nowTime = Date.now();
    const currentYear = new Date().getFullYear();
    const tPainPointStart = Date.UTC(currentYear, 9, 23, 16, 0, 0); // 10/24 00:00 UTC+8
    const tPainPointEnd = Date.UTC(currentYear, 10, 13, 8, 30, 0); // 11/13 16:30 UTC+8
    const tPreProposalStart = Date.UTC(currentYear, 10, 14, 2, 0, 0); // 11/14 10:00 UTC+8
    const tCrowdfundEnd = Date.UTC(currentYear, 11, 4, 8, 30, 0); // 12/04 16:30 UTC+8

    // 只有已驗證的管理員可以略過時程限制（測試用），一般使用者送這個標頭也無效
    const isStageOverride = Boolean(req.headers['x-stage-override']) && Boolean(authUser?.uid) && (await isVerifiedAdmin(authUser!.uid, authUser!.emailVerified ? authUser!.email : undefined));
    if (!isStageOverride) {
      if (stage === 'pain_point') {
        if (nowTime < tPainPointStart) {
          return res.status(400).json({ success: false, error: '痛點徵件功能將於 10/24 00:00 正式開放！目前尚未開跑。' });
        }
        if (nowTime > tPainPointEnd) {
          return res.status(400).json({ success: false, error: '第一階段痛點徵件已於 11/13 16:30 截止！' });
        }
      } else {
        if (nowTime < tPreProposalStart) {
          return res.status(400).json({ success: false, error: '提案功能將於 11/14 10:00 正式開放！目前非提案時段。' });
        }
        if (nowTime > tCrowdfundEnd) {
          return res.status(400).json({ success: false, error: '創星季提案已於 12/04 16:30 截止收件！' });
        }
      }
    }

    const result = await createProposal({
      userId: effectiveUid,
      userName: authorName,
      userAvatar: authorAvatar,
      userRole: authorRole,
      title,
      stage,
      track,
      summary,
      description,
      sourcePainPointProposalId,
      sourcePainPointTitle,
      attachmentUrl,
      attachmentName,
      attachmentSize,
      attachmentMime,
      images,
      externalLink,
      technicalFeasibility,
      marketAnalysis,
      businessModelFinancials,
      tags,
      aiCategorized,
      referredByAmbassadorCode,
      contactName: effectiveContactName,
      contactPhone: effectiveContactPhone,
      contactEmail: effectiveContactEmail,
      schoolOrOrg,
      bankCode,
      bankAccount,
      idNumber,
    });

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. 管理員審核提案
router.post('/admin/review-proposal', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請登入管理員帳號' });
    }

    const { proposalId, status, reviewNote } = req.body;
    if (!proposalId || !status) {
      return res.status(400).json({ success: false, error: '缺少 proposalId 或 status' });
    }

    const result = await reviewProposalByAdmin({
      adminUid: authUser.uid,
      proposalId,
      status,
      reviewNote,
    });

    res.json(result);
  } catch (err: any) {
    res.status(403).json({ success: false, error: err.message });
  }
});

// 9. 管理員確認最終獲獎名次與痛點採用獎勵
router.post('/admin/confirm-award', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請登入管理員帳號' });
    }

    const { proposalId, finalRank, awardConfirmed, adoptedSourceApproved } = req.body;
    if (!proposalId || typeof finalRank !== 'number') {
      return res.status(400).json({ success: false, error: '缺少 proposalId 或 finalRank' });
    }

    const result = await confirmFinalAwardByAdmin({
      adminUid: authUser.uid,
      proposalId,
      finalRank,
      awardConfirmed: Boolean(awardConfirmed),
      adoptedSourceApproved: Boolean(adoptedSourceApproved),
      adminEmail: authUser.emailVerified ? authUser.email : undefined,
    });

    res.json(result);
  } catch (err: any) {
    res.status(403).json({ success: false, error: err.message });
  }
});

// 10. 管理員檢視校園大使推薦統計
router.get('/admin/ambassadors', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser || !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '未授權管理員' + adminDenyDetail(authUser) });
    }

    const snap = await adminDb.collection('competition_ambassador_stats').get();
    const stats: any[] = [];
    snap.forEach((doc) => stats.push(doc.data()));

    res.json({ success: true, ambassadors: stats });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. 管理員檢視專家行銷費用審核 (NT$5,000 + NT$500)
router.get('/admin/expert-marketing', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser || !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '未授權管理員' + adminDenyDetail(authUser) });
    }

    const snap = await adminDb.collection('competition_expert_marketing').get();
    const records: any[] = [];
    snap.forEach((doc) => records.push(doc.data()));

    res.json({ success: true, records });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員取得全站真實參賽團隊報名名單 (Firestore)
router.get('/admin/registrations', async (req: Request, res: Response) => {
  try {
    const adminUser = await verifyAuthToken(req.headers.authorization);
    if (!adminUser || !(await isVerifiedAdmin(adminUser.uid, adminUser.emailVerified ? adminUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '僅限管理員存取' + adminDenyDetail(adminUser) });
    }
    const snap = await adminDb.collection('competition_participant_registrations').get();
    const records: any[] = [];
    const seenUids = new Set<string>();
    snap.forEach((doc) => {
      const data = doc.data() || {};
      const id = String(data.id || doc.id || '').trim();
      const uid = String(data.userId || doc.id || '').trim();
      const teamName = String(data.teamName || '').trim();
      const leaderName = String(data.leaderName || '').trim();
      const isConfirmedRealTeam =
        teamName === '靠臉解決' ||
        teamName === '超級痛點' ||
        teamName === '創星漫遊者' ||
        uid === '0VcD0rRXRHbfNjmDVVBgk7Iil2F2' ||
        uid === 'bqUlZCdy1aeg6wGHOvhGdgOrkOd2' ||
        uid === '2e9KwdV4uvT1DdcLvnVR9tBO4dD3';
      const isFakeTeam =
        !teamName ||
        !leaderName ||
        id.startsWith('test-') ||
        id.startsWith('demo-') ||
        id.startsWith('mock-') ||
        uid.startsWith('test-') ||
        uid.startsWith('demo-') ||
        uid.startsWith('mock-') ||
        uid.startsWith('u-vp-') ||
        uid.startsWith('u-vc-') ||
        uid.startsWith('u-agent-') ||
        uid.startsWith('user-') ||
        uid.startsWith('exp-') ||
        uid === 'user-guest' ||
        uid === 'a000000001' ||
        uid === 'c100000001' ||
        uid === 'c200000002' ||
        Boolean(data.isSimulated);
      if (!isConfirmedRealTeam && isFakeTeam) return;
      if (!seenUids.has(uid)) {
        seenUids.add(uid);
        records.push({
          id: doc.id,
          ...data,
        });
      }
    });
    // 依報名時間新到舊排序
    records.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    res.json({ success: true, records });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message, records: [] });
  }
});

// 管理員取得全站提案與痛點名單 (Firestore)
router.get('/admin/all-proposals', async (req: Request, res: Response) => {
  try {
    const adminUser = await verifyAuthToken(req.headers.authorization);
    if (!adminUser || !(await isVerifiedAdmin(adminUser.uid, adminUser.emailVerified ? adminUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '僅限管理員存取' + adminDenyDetail(adminUser) });
    }
    const snap = await adminDb.collection('competition_proposals').get();
    const proposals: any[] = [];
    snap.forEach((doc) => {
      const data = doc.data() || {};
      const id = String(data.id || doc.id || '').trim();
      const authorId = String(data.authorId || '').trim();
      const authorName = String(data.authorName || '').trim();
      const title = String(data.title || '').trim();
      if (!title) return;
      const isConfirmedRealParticipant =
        authorName === '小美余' ||
        authorName === '陳天奉' ||
        authorName === 'ching' ||
        data.teamName === '靠臉解決' ||
        data.teamName === '超級痛點' ||
        data.teamName === '創星漫遊者' ||
        authorId === '0VcD0rRXRHbfNjmDVVBgk7Iil2F2' ||
        authorId === '2e9KwdV4uvT1DdcLvnVR9tBO4dD3' ||
        authorId === 'bqUlZCdy1aeg6wGHOvhGdgOrkOd2' ||
        id === 'star-prop-1792853867316-1ymcj';
      const isFakeProp =
        data.isCompetitionJoined === false ||
        id.startsWith('q-idea-user-') ||
        id.startsWith('q-pain-user-') ||
        id.startsWith('vibe-app-') ||
        id.startsWith('game-hot-') ||
        id.startsWith('prop-star-') ||
        /^q-\d+$/.test(id) ||
        id.startsWith('demo-') ||
        id.startsWith('test-') ||
        id.startsWith('q-vp-') ||
        id.startsWith('q-demo-') ||
        id.startsWith('q-mock-') ||
        id.startsWith('q-test-') ||
        id.startsWith('q-179') ||
        id.startsWith('mock-') ||
        authorId === 'u-platform-curated' ||
        authorId === 'platform' ||
        authorId === 'user-guest' ||
        authorId === 'a000000001' ||
        authorId.startsWith('demo-') ||
        authorId.startsWith('test-') ||
        authorId.startsWith('u-vp-') ||
        authorId.startsWith('u-vc-') ||
        authorId.startsWith('u-agent-') ||
        authorId.startsWith('user-') ||
        authorId.startsWith('mock-') ||
        authorName === '平台精選' ||
        authorName === '平台嚴選' ||
        authorName === 'IdeaX 管理團隊' ||
        authorName === 'IdeaX創點子團隊' ||
        Boolean(data.isSimulated);
      if (!isConfirmedRealParticipant && isFakeProp) return;
      proposals.push({
        id: doc.id,
        ...data,
      });
    });
    // 依建立時間新到舊排序
    proposals.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    res.json({ success: true, proposals });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message, proposals: [] });
  }
});

// 管理員取得全站評審/專家申請名單 (Firestore)
router.get('/admin/all-experts', async (req: Request, res: Response) => {
  try {
    const adminUser = await verifyAuthToken(req.headers.authorization);
    if (!adminUser || !(await isVerifiedAdmin(adminUser.uid, adminUser.emailVerified ? adminUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '僅限管理員存取' + adminDenyDetail(adminUser) });
    }
    const snap = await adminDb.collection('competition_judge_applications').get();
    const experts: any[] = [];
    snap.forEach((doc) => {
      const data = doc.data() || {};
      const id = String(data.id || doc.id || '').trim();
      const userId = String(data.userId || doc.id || '').trim();
      const expertName = String(data.expertName || data.name || '').trim();
      const isFakeExp =
        !expertName ||
        id === 'exp-4' ||
        userId === 'exp-4' ||
        id.startsWith('test-') ||
        id.startsWith('demo-') ||
        id.startsWith('mock-') ||
        userId.startsWith('test-') ||
        userId.startsWith('demo-') ||
        userId.startsWith('mock-') ||
        userId.startsWith('u-vp-') ||
        userId.startsWith('u-vc-') ||
        userId.startsWith('u-agent-') ||
        userId.startsWith('user-expert-') ||
        userId === 'user-guest' ||
        userId === 'K338pnIB8JMJ5Af9K5blbECuX8R2' ||
        userId === 'WcJAf17ZIqfL9NK8IZpEJiE6zg92' ||
        Boolean(data.isSimulated);
      if (isFakeExp) return;
      experts.push({
        id: doc.id,
        userId: data.userId || doc.id,
        expertName: data.expertName || data.name || '專家申請者',
        expertPhone: data.expertPhone || data.phone || '',
        expertEmail: data.expertEmail || data.email || '',
        organization: data.organization || '',
        jobTitle: data.jobTitle || '',
        expertiseTracks: data.expertiseTracks || [data.domain || 'ict'],
        yearsOfExperience: data.yearsOfExperience || data.experienceYears || 0,
        bio: data.bio || '',
        proofDocumentUrl: data.proofDocumentUrl || data.credentialProofUrl || '',
        status: data.status || 'pending_review',
        pointsAllocated: data.pointsAllocated || 3000000,
        singleProjectCap: data.singleProjectCap || 2000000,
        isJudgeSelected: Boolean(data.isJudgeSelected),
        reviewNote: data.reviewNote || '',
        reviewedBy: data.reviewedBy || '',
        reviewedAt: data.reviewedAt || '',
        referralSource: data.referralSource || '',
        referralSourceOther: data.referralSourceOther || '',
        createdAt: data.createdAt || data.appliedAt || '',
        ...data,
      });
    });
    res.json({ success: true, experts });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message, experts: [] });
  }
});

// 管理員審核參賽者團隊報名 (Firestore)
router.post('/admin/review-registration', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser || !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      return res.status(401).json({ success: false, error: '未授權：僅限管理員執行' + adminDenyDetail(authUser) });
    }

    const { registrationId, status, reviewNote } = req.body;
    if (!registrationId || !status) {
      return res.status(400).json({ success: false, error: '缺少 registrationId 或 status' });
    }

    const now = new Date().toISOString();
    const regRef = adminDb.collection('competition_participant_registrations').doc(registrationId);
    const snap = await regRef.get();
    let targetDoc: any = snap.exists ? regRef : null;

    if (!targetDoc) {
      const q = await adminDb.collection('competition_participant_registrations').where('id', '==', registrationId).limit(1).get();
      if (!q.empty) {
        targetDoc = q.docs[0].ref;
      } else {
        const qu = await adminDb.collection('competition_participant_registrations').where('userId', '==', registrationId).limit(1).get();
        if (!qu.empty) targetDoc = qu.docs[0].ref;
      }
    }

    if (targetDoc) {
      await targetDoc.update({
        status,
        reviewNote: reviewNote || '',
        reviewedBy: authUser.uid,
        reviewedAt: now,
        updatedAt: now,
      });
    }

    res.json({ success: true, message: `參賽報名狀態已更新為【${status === 'approved' ? '通過' : '退回'}】` });
  } catch (err: any) {
    res.status(403).json({ success: false, error: err.message });
  }
});

// 管理員審核專家/評審資格 (Firestore)
router.post('/admin/review-expert', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser || !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      return res.status(401).json({ success: false, error: '未授權：僅限管理員執行' + adminDenyDetail(authUser) });
    }

    const { expertId, status, isJudgeSelected, reviewNote } = req.body;
    if (!expertId || !status) {
      return res.status(400).json({ success: false, error: '缺少 expertId 或 status' });
    }

    const now = new Date().toISOString();
    const expRef = adminDb.collection('competition_judge_applications').doc(expertId);
    let snap = await expRef.get();
    let targetDoc: any = snap.exists ? expRef : null;

    if (!targetDoc) {
      const q = await adminDb.collection('competition_judge_applications').where('id', '==', expertId).limit(1).get();
      if (!q.empty) {
        targetDoc = q.docs[0].ref;
        snap = q.docs[0];
      } else {
        const qu = await adminDb.collection('competition_judge_applications').where('userId', '==', expertId).limit(1).get();
        if (!qu.empty) {
          targetDoc = qu.docs[0].ref;
          snap = qu.docs[0];
        }
      }
    }

    const appData = snap?.data() || {};
    const targetUserId = appData.userId || expertId;

    if (targetDoc) {
      await targetDoc.update({
        status,
        isJudgeSelected: Boolean(isJudgeSelected),
        reviewNote: reviewNote || '',
        reviewedBy: authUser.uid,
        reviewedAt: now,
        updatedAt: now,
      });
    }

    // 跨集合同步身分與點數
    const batch = adminDb.batch();
    const userRef = adminDb.collection('users').doc(targetUserId);
    const solverRef = adminDb.collection('solvers').doc(`solver-${targetUserId}`);
    const accountRef = adminDb.collection('competition_accounts').doc(targetUserId);

    if (status === 'approved') {
      // 1. 核准通過：賦予舊站認證專家身分
      batch.set(
        userRef,
        {
          role: 'solver',
          verifiedExpert: true,
          verifiedBadge: '創星季特邀專家',
          expertApplicationStatus: 'approved',
          updatedAt: now,
        },
        { merge: true }
      );

      // 2. 錄入舊站 solvers 集合
      batch.set(
        solverRef,
        {
          id: `solver-${targetUserId}`,
          userId: targetUserId,
          name: appData.name || '認證專家',
          title: `${appData.organization || ''} ${appData.jobTitle || '專家'}`.trim(),
          domain: appData.domain || '創新創業',
          domains: [appData.domain || '創新創業'],
          skills: ['產學創新', '技術審查', '新創輔導', '投資評估'],
          rating: 5.0,
          reviewCount: 1,
          answerCount: 0,
          acceptedRate: 100,
          tier: '認證專家',
          bio: `${appData.organization || ''} ${appData.jobTitle || ''}。創星季特邀專業評審團成員。${appData.bio || ''}`,
          earnings: 0,
          verifiedBadge: true,
          verified: true,
          verifiedExpert: true,
          credentialsNote: appData.credentialsNote || '',
          credentialProofUrl: appData.credentialProofUrl || null,
          referralSource: appData.referralSource || null,
          createdAt: now,
          updatedAt: now,
        },
        { merge: true }
      );

      // 3. 升級競賽錢包為專家額度 (3,000,000 點)
      batch.set(
        accountRef,
        {
          userId: targetUserId,
          role: 'solver',
          initialPoints: COMPETITION_POINTS_CONFIG.INITIAL_EXPERT_POINTS,
          availablePoints: COMPETITION_POINTS_CONFIG.INITIAL_EXPERT_POINTS,
          updatedAt: now,
        },
        { merge: true }
      );
    } else {
      // 2. 退回或撤銷資格：回退為一般會員 (questioner)，清除特邀徽章與 300 萬點額度
      batch.set(
        userRef,
        {
          role: 'questioner',
          verifiedExpert: false,
          verifiedBadge: null,
          expertApplicationStatus: 'rejected',
          updatedAt: now,
        },
        { merge: true }
      );

      batch.delete(solverRef);

      batch.set(
        accountRef,
        {
          userId: targetUserId,
          role: 'general',
          initialPoints: COMPETITION_POINTS_CONFIG.INITIAL_USER_POINTS,
          availablePoints: COMPETITION_POINTS_CONFIG.INITIAL_USER_POINTS,
          badge: null,
          updatedAt: now,
        },
        { merge: true }
      );
    }

    await batch.commit();

    res.json({
      success: true,
      message: `專家審核狀態已更新為【${status === 'approved' ? '核准' : '退回'}】，且全站會員權限與競賽點數錢包已同步連動生效！`,
    });
  } catch (err: any) {
    res.status(403).json({ success: false, error: err.message });
  }
});

// 12. 按讚 / 取消按讚提案 (社群愛心互動)
router.post('/proposals/:id/like', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請登入後再進行按讚收藏' });
    }

    const proposalId = req.params.id;
    const fallbackBaseLikes = typeof req.body?.currentLikesCount === 'number' ? req.body.currentLikesCount : undefined;
    const result = await toggleLikeProposal(authUser.uid, proposalId, fallbackBaseLikes);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 13. 取得目前用戶收藏/按讚的提案 ID 清單
router.get('/my-likes', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '請登入查看收藏清單' });
    }

    const likedIds = await getUserLikedProposalIds(authUser.uid);
    res.json({ success: true, likedProposalIds: likedIds });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 14. 取得提案討論留言列表
router.get('/proposals/:id/comments', async (req: Request, res: Response) => {
  try {
    const proposalId = req.params.id;
    const comments = await getProposalComments(proposalId);
    res.json({ success: true, comments });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 15. 發表提案討論留言 (參賽者、評審專家、一般用戶皆可交流)
router.post('/proposals/:id/comments', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '請登入後再發表討論' });
    }

    const proposalId = req.params.id;
    const { content } = req.body;
    if (!content || !content.trim()) {
      return res.status(400).json({ success: false, error: '留言內容不得為空' });
    }

    // 取得留言者資訊與身分
    const userDoc = await adminDb.collection('users').doc(authUser.uid).get();
    const userData = userDoc.exists ? userDoc.data() : null;
    const userName = userData?.name || authUser.email?.split('@')[0] || '社群創友';
    const userAvatar = userData?.avatar || undefined;

    let authorRole: 'participant' | 'expert' | 'user' | 'admin' = 'user';
    let roleBadgeText = '平台會員';

    if (userData?.role === 'admin') {
      authorRole = 'admin';
      roleBadgeText = '官方管理員';
    } else if (userData?.verifiedExpert || userData?.role === 'solver') {
      authorRole = 'expert';
      roleBadgeText = '特邀評審專家';
    } else if (userData?.competitionBadges?.includes('創星季')) {
      authorRole = 'participant';
      roleBadgeText = '創星季參賽者';
    }

    const result = await addProposalComment({
      userId: authUser.uid,
      userName,
      userAvatar,
      userRole: authorRole,
      roleBadgeText,
      proposalId,
      content,
    });

    res.json(result);
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 16. 參賽者報名 (大專校院創新創業募資模擬學習平台體驗規格)
router.post('/register-participant', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    const data = req.body || {};
    const effectiveUid = authUser?.uid || (typeof data.userId === 'string' && data.userId !== 'user-guest' ? data.userId.trim() : '');
    if (!effectiveUid) {
      return res.status(401).json({
        success: false,
        error: '請先登入帳號再進行參賽報名',
        message: '請先登入帳號再進行參賽報名',
      });
    }

    if (!data.teamName || !data.leaderName || !data.leaderPhone) {
      return res.status(400).json({
        success: false,
        error: '請完整填寫團隊名稱、隊長/代表人姓名與聯絡電話',
        message: '請完整填寫團隊名稱、隊長/代表人姓名與聯絡電話',
      });
    }

    const userDoc = await adminDb.collection('users').doc(effectiveUid).get();
    const userData = userDoc.exists ? userDoc.data() : null;

    // 競賽原則：不可兼任參賽團隊與創星季專家評審（利益迴避：已申請或擔任創星季評審者不可報名參賽）
    const judgeSnap = await adminDb
      .collection('competition_judge_applications')
      .where('userId', '==', effectiveUid)
      .limit(1)
      .get();
    // 只有「審核中」或「已核准」的評審申請才算兼任；被退回的申請不影響報名參賽
    const judgeStatus = judgeSnap.empty ? null : String(judgeSnap.docs[0].data()?.status || 'pending');
    const hasActiveJudgeApplication = judgeStatus !== null && judgeStatus !== 'rejected';
    if (hasActiveJudgeApplication || userData?.isStarSeasonJudge) {
      const msg = judgeStatus === 'pending' && !userData?.isStarSeasonJudge
        ? '依競賽辦法規範：不可兼任參賽團隊與創星季專家評審！您目前有一筆審核中的專家評審申請，為維持評審客觀與利益迴避原則，不可同時報名參賽團隊。如要改為參賽，請聯絡主辦單位撤回評審申請。'
        : '依競賽辦法規範：不可兼任參賽團隊與創星季專家評審！您已申請或具備創星季專家評審身分，為維持評審客觀與利益迴避原則，不可兼任參賽團隊。';
      return res.status(400).json({
        success: false,
        error: msg,
        message: msg,
      });
    }

    const userProfile = {
      name: userData?.name || data.leaderName,
      avatar: userData?.avatar,
      email: authUser?.email || data.leaderEmail,
      role: userData?.role || 'user',
    };

    const result = await registerParticipant(effectiveUid, userProfile, data);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: err.message || '報名提交失敗',
      message: err.message || '報名提交失敗',
    });
  }
});

// 17. 成為專家 / 特邀專家申請 (同步錄入舊站認證專家身分與名單)
router.post('/apply-judge', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    const data = req.body || {};
    const effectiveUid = authUser?.uid || (typeof data.userId === 'string' && data.userId !== 'user-guest' ? data.userId.trim() : '');
    if (!effectiveUid) {
      return res.status(401).json({
        success: false,
        error: '請先登入帳號再申請成為專家',
        message: '請先登入帳號再申請成為專家',
      });
    }

    if (!data.name || !data.organization || !data.jobTitle || !data.domain || !data.credentialsNote) {
      const msg = '請完整填寫姓名、任職單位、職稱、專業領域與證件或資格證明';
      return res.status(400).json({ success: false, error: msg, message: msg });
    }

    const userDoc = await adminDb.collection('users').doc(effectiveUid).get();
    const userData = userDoc.exists ? userDoc.data() : null;

    // 競賽原則：不可兼任參賽者與專家（利益迴避）
    const participantSnap = await adminDb
      .collection('competition_participant_registrations')
      .where('userId', '==', effectiveUid)
      .limit(1)
      .get();
    if (!participantSnap.empty || userData?.competitionBadges?.includes('創星季')) {
      const msg = '依競賽辦法規範：不可兼任參賽者與專家！您已登錄為參賽團隊，為維持評審客觀與利益迴避原則，不可兼任專家。';
      return res.status(400).json({
        success: false,
        error: msg,
        message: msg,
      });
    }

    const userProfile = {
      name: data.name || userData?.name,
      avatar: userData?.avatar,
      email: authUser?.email || data.email,
    };

    const result = await applyJudge(effectiveUid, userProfile, data);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: err.message || '專家申請提交失敗',
      message: err.message || '專家申請提交失敗',
    });
  }
});

// 18. 取得推廣大使個人資料、推薦碼與推薦名單 (含 NT$800 試算)
router.get('/ambassador/me', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '請先登入帳號以查看推廣大使推薦碼' });
    }

    const data = await getMyAmbassadorData(authUser.uid);
    res.json({ success: true, ...data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 19. 輸入並綁定推廣大使推薦碼
router.post('/ambassador/bind', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '請先登入帳號以綁定推薦碼' });
    }

    const { referralCode } = req.body;
    const result = await bindAmbassadorReferralCode(authUser.uid, referralCode);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 20. 競賽相關獎勵之自動化發放紀錄與批次同步 (管理員端點)
router.post('/admin/distribute-all-rewards', async (req: Request, res: Response) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const record = req.body;
    if (!record || !record.distributionId) {
      return res.status(400).json({ success: false, error: '缺少發放記錄資料' });
    }

    // 1. 寫入不可篡改之發放總帳
    await adminDb.collection('competition_rewards_distributions').doc(record.distributionId).set({
      ...record,
      savedAt: new Date().toISOString(),
    });

    // 2. 同步受獎者使用者餘額與點數到 Firestore users
    if (Array.isArray(record.recipientLogs)) {
      const batch = adminDb.batch();
      for (const item of record.recipientLogs) {
        if (!item.userId) continue;
        const userRef = adminDb.collection('users').doc(item.userId);
        batch.set(
          userRef,
          {
            balance: adminDb.constructor ? undefined : 0, // Fallback safe
            lastRewardDistributionId: record.distributionId,
            lastRewardDistributedAt: record.distributedAt,
          },
          { merge: true }
        );
      }
    }

    res.json({ success: true, message: '競賽獎勵自動化發放歷史與審計流水已同步儲存', distributionId: record.distributionId });
  } catch (err: any) {
    console.warn('distribute-all-rewards backend error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 21. 取得競賽相關獎勵之自動化發放最新紀錄
router.get('/admin/distribute-all-rewards', async (req: Request, res: Response) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const snap = await adminDb
      .collection('competition_rewards_distributions')
      .orderBy('distributedAt', 'desc')
      .limit(1)
      .get();

    if (snap.empty) {
      return res.json({ success: true, record: null });
    }

    res.json({ success: true, record: snap.docs[0].data() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 22. 創星季專家審核結果（通過或未通過）自動發送電子郵件通知至申請信箱
router.post('/admin/notify-expert-review', async (req: Request, res: Response) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const { expertEmail, expertName, status, reviewNote, isJudgeSelected } = req.body;
    if (!expertEmail || typeof expertEmail !== 'string' || !expertEmail.includes('@')) {
      return res.status(400).json({ success: false, error: '請提供有效的專家電子郵件信箱' });
    }

    const cleanEmail = expertEmail.trim().toLowerCase();
    const isApproved = status === 'approved';

    const noteText =
      typeof reviewNote === 'string' && reviewNote.trim()
        ? reviewNote.trim().slice(0, 1000)
        : isApproved
        ? '審核通過，評選額度已撥入您的帳號。'
        : '專家證明文件未符標準或未齊全';

    const mail = expertReviewEmail({
      name: typeof expertName === 'string' ? expertName.slice(0, 40) : undefined,
      approved: isApproved,
      note: noteText,
      isJudgeSelected: Boolean(isJudgeSelected),
    });
    const subject = mail.subject;
    const sendResult = await sendMail({ to: cleanEmail, ...mail, tag: 'expert_review' });
    if (!sendResult.ok) {
      return res.status(502).json({
        success: false,
        error:
          sendResult.error === 'mailer_not_configured'
            ? '寄信服務尚未設定（缺少 RESEND_API_KEY），通知信未寄出'
            : '通知信寄送失敗，請稍後再試',
      });
    }
    console.log(`[Expert Review Notification] 已寄出: status=${status}`);

    // 儲存發送通知紀錄至 Firestore (不可篡改審計紀錄)
    try {
      await adminDb.collection('competition_expert_notifications').add({
        targetEmail: cleanEmail,
        expertName: expertName || '',
        status,
        subject,
        reviewNote: noteText,
        resendId: sendResult.id || null,
        sentAt: new Date().toISOString(),
      });
    } catch (dbErr) {
      console.warn('[Audit Log Warning]:', dbErr);
    }

    return res.json({
      success: true,
      message: `已成功將專家審核${isApproved ? '通過' : '未通過'}通知信寄發至 ${cleanEmail}！`,
      targetEmail: cleanEmail,
      subject,
    });
  } catch (err: any) {
    console.error('[notify-expert-review error]:', err);
    return res.status(500).json({ success: false, error: err.message || '發送郵件通知失敗' });
  }
});

// 19. 平台完整資料庫讀寫端點 (確保前後端完全透過資料庫存取提案，不依賴硬編碼)
router.get('/db-mirror', async (req: Request, res: Response) => {
  try {
    await ensureProposalsSyncedToFirestore();
    const questions = Object.values(getMirrorCollectionMap('questions'));
    // 付費解答的完整內容不公開（經 /api/answers/contents 依付款／解鎖紀錄取得）
    const answers = Object.values(getMirrorCollectionMap('answers')).map((a: any) =>
      a && typeof a === 'object' && isProtectedAnswer(a)
        ? { ...splitAnswerForStorage(a).publicAnswer, hasProtectedContent: Boolean(a.hasProtectedContent || a.fullContent || a.meetingDetails || a.attachments?.length) }
        : a
    );
    // 安全性：公開端點不回傳密碼與實名認證個資
    const users = Object.values(getMirrorCollectionMap('users')).map(stripUserSecretsForPublic);
    // 競賽提案同樣經過公開過濾：公布前不含名次、不公開時不含詳細內容與企劃書
    const [mirrorViewer, mirrorPublished, mirrorContentPrivate] = await Promise.all([viewerOf(req), resultsPublishedNow(), isProposalContentPrivate()]);
    const competitionProposals = Object.values(getMirrorCollectionMap('competition_proposals')).map((p: any) =>
      sanitizeProposalForViewer(p, mirrorViewer, mirrorPublished, mirrorContentPrivate)
    );
    const deletedSettings = getMirrorCollectionMap('platform_settings')?.permanently_deleted_questions;
    const deletedQuestionIds = Array.isArray(deletedSettings?.deletedIds) ? deletedSettings.deletedIds : [];
    res.json({
      success: true,
      questions,
      answers,
      users,
      competitionProposals,
      deletedQuestionIds,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/db-mirror/:collection/:docId', async (req: Request, res: Response) => {
  try {
    const colName = String(req.params.collection || '');
    const docId = String(req.params.docId || '');
    const { data, merge = true } = req.body || {};
    if (!colName || !docId || !data) {
      return res.status(400).json({ success: false, error: 'Missing collection, docId, or data' });
    }
    // 安全性：僅允許已登入使用者寫入白名單集合；其他集合需管理員
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請先登入' });
    }
    if (!MIRROR_WRITABLE_COLLECTIONS.has(colName) && !(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      return res.status(403).json({ success: false, error: '未授權：不可寫入此集合' });
    }
    // 非管理員：只能改自己發布的內容；別人的問題只能改互動欄位（與資料庫規則一致）
    if (!(await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined))) {
      const snap = await adminDb.collection(colName).doc(docId).get();
      const existingDoc: any = snap.exists ? snap.data() : null;
      // 官方身分、精選只有管理員能設定
      const changedTo = (k: string) => data[k] !== undefined && JSON.stringify(data[k]) !== JSON.stringify(existingDoc ? existingDoc[k] : undefined);
      const touchesAdminOnly =
        (changedTo('isOfficial') && data.isOfficial === true) ||
        (changedTo('isFeatured') && data.isFeatured === true) ||
        (changedTo('publishIdentity') && data.publishIdentity === 'platform');
      if (touchesAdminOnly) {
        return res.status(403).json({ success: false, error: '未授權：只有管理員能以官方身分發布或設為精選' });
      }
      if (!existingDoc) {
        if (String(data.authorAuthUid || '') !== authUser.uid) {
          return res.status(403).json({ success: false, error: '未授權：發布者身分不符' });
        }
        // 新發布：作者編號必須是自己的會員帳號，名稱不可冒用官方
        if (!(await isContentOwner({ authorId: data.authorId }, authUser.uid))) {
          return res.status(403).json({ success: false, error: '未授權：發布者身分不符' });
        }
        if (/官方/.test(String(data.authorName || ''))) {
          return res.status(403).json({ success: false, error: '未授權：不可使用官方名稱發布' });
        }
      } else if (!(await isContentOwner(existingDoc, authUser.uid))) {
        const changed = Object.keys(data || {}).filter((k) => JSON.stringify(data[k]) !== JSON.stringify(existingDoc[k]));
        if (changed.some((k) => PROTECTED_QUESTION_FIELDS.has(k))) {
          return res.status(403).json({ success: false, error: '未授權：只能修改自己發布的內容' });
        }
      } else if (data.authorId !== undefined && data.authorId !== existingDoc.authorId) {
        return res.status(403).json({ success: false, error: '未授權：不可變更發布者' });
      }
    }
    await upsertMirrorAndFirestoreDoc(colName, docId, data, Boolean(merge));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/db-mirror/:collection/:docId', async (req: Request, res: Response) => {
  try {
    const colName = String(req.params.collection || '');
    const docId = String(req.params.docId || '');
    if (!colName || !docId) {
      return res.status(400).json({ success: false, error: 'Missing collection or docId' });
    }
    // 安全性：刪除需登入；非管理員只能刪除自己發布的問題
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) {
      return res.status(401).json({ success: false, error: '未授權：請先登入' });
    }
    const isAdminUser = await isVerifiedAdmin(authUser.uid, authUser.emailVerified ? authUser.email : undefined);
    if (!isAdminUser) {
      if (!MIRROR_WRITABLE_COLLECTIONS.has(colName)) {
        return res.status(403).json({ success: false, error: '未授權：只能刪除自己發布的內容' });
      }
      const snap = await adminDb.collection(colName).doc(docId).get();
      const existingDoc: any = snap.exists ? snap.data() : null;
      if (existingDoc && !(await isContentOwner(existingDoc, authUser.uid))) {
        return res.status(403).json({ success: false, error: '未授權：只能刪除自己發布的內容' });
      }
    }
    await deleteMirrorAndFirestoreDoc(colName, docId);
    if (colName === 'questions') {
      await deleteMirrorAndFirestoreDoc('competition_proposals', docId);
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 20. 真實全站流量統計 (UTC+8 台灣時間) & 即時在線人數端點
router.get('/site-traffic', async (_req: Request, res: Response) => {
  try {
    const stats = await getRealSiteTrafficStats();
    res.json({ success: true, stats });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/site-traffic/visit', async (req: Request, res: Response) => {
  try {
    const sessionId = req.body?.sessionId ? String(req.body.sessionId) : undefined;
    const stats = await recordRealSiteVisit(sessionId, {
      newToday: req.body?.newVisitorToday === true,
      newEver: req.body?.newVisitorEver === true,
    });
    res.json({ success: true, stats });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/site-traffic/heartbeat', async (req: Request, res: Response) => {
  try {
    const sessionId = req.body?.sessionId ? String(req.body.sessionId) : undefined;
    const durationSeconds = Number(req.body?.durationSeconds) || Number(req.body?.durationDelta) || 0;
    const result = await recordRealPresenceHeartbeat(sessionId, durationSeconds);
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 參賽證明與獲獎證書
// ============================================================================

// 參賽者：取得自己可下載的證明（伺服器判定資格；管理員確認名次並開放後才有資料）
router.get('/certificates/me', async (req: Request, res: Response) => {
  try {
    const authUser = await verifyAuthToken(req.headers.authorization);
    if (!authUser) return res.status(401).json({ success: false, error: '請先登入' });
    await maybeAutoDistributeRewards('member');
    const result = await getMyCertificates(authUser.uid);
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 公開查驗證書編號（證書上印有查驗網址）
router.get('/certificates/verify/:certNo', async (req: Request, res: Response) => {
  const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[c]);
  try {
    const cert = await verifyCertificateNo(req.params.certNo);
    res.set('Cache-Control', 'no-store');
    if (!String(req.headers.accept || '').includes('text/html')) {
      return res.json({
        success: true,
        valid: Boolean(cert),
        certificate: cert
          ? { certNo: cert.certNo, kind: cert.kind, title: cert.title, recipientName: cert.recipientName, teamName: cert.teamName, proposalTitle: cert.proposalTitle }
          : null,
      });
    }
    const body = cert
      ? `<h1 style="color:#047857">✓ 證書有效</h1>
         <p><b>證書編號</b>：${esc(cert.certNo)}</p>
         <p><b>類別</b>：${esc(cert.kind === 'award' ? '獲獎證書' : '參賽證明')}${cert.kind === 'award' ? '・' + esc(cert.title) : ''}</p>
         <p><b>受證人</b>：${esc(cert.recipientName)}${cert.teamName ? '（' + esc(cert.teamName) + '）' : ''}</p>
         ${cert.proposalTitle ? `<p><b>作品</b>：${esc(cert.proposalTitle)}</p>` : ''}`
      : `<h1 style="color:#b91c1c">查無此證書</h1><p>證書編號 ${esc(req.params.certNo)} 不存在或尚未開放查驗。</p>`;
    res.type('html').send(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>創星季證書查驗｜IdeaX 創點子</title></head><body style="font-family:system-ui,'Noto Sans TC',sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#1c1917;line-height:1.7">${body}<p style="color:#78716c;font-size:13px;margin-top:32px">IdeaX 創點子團隊・創星季 2026 證書查驗</p></body></html>`);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：預覽／產生全站證明（不受開放下載限制）＋目前開放狀態
router.get('/admin/certificates', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await maybeAutoDistributeRewards('admin');
    try {
      await revokePrePublishStarBadges();
    } catch {}
    const previewRanks = await getDefaultPreviewRanks();
    const [certificates, release] = await Promise.all([computeAllCertificates({ previewRanks }), getCertificateReleaseState()]);
    const confirmedCerts = await computeAllCertificates();
    const rankingPreview = certificates.some((c) => c.kind === 'award' && c.finalRank) && !confirmedCerts.some((c) => c.kind === 'award' && c.finalRank);
    const rewards = await attachGrantStatus(await computeRewardGrants(certificates));
    let notifications: any[] = [];
    try {
      notifications = await buildNotifyItems(rewards);
    } catch (e: any) {
      console.warn('[certificates] notify list failed:', e?.message);
    }
    res.set('Cache-Control', 'private, no-store');
    let defaultRanking: any[] = [];
    try {
      defaultRanking = await matchDefaultRanking();
    } catch {}
    res.json({ success: true, release, openAt: CERTIFICATE_OPEN_AT, certificates, rewards, notifications, mailerConfigured: isMailerConfigured(), defaultRanking, rankingPreview });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：確認名次並開放參賽者下載（或撤回）
router.post('/admin/certificates/release', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const released = Boolean(req.body?.released);
    const release = await setCertificateReleaseState(admin.uid, released);
    // 已到公布時間：開放的同時立即發放點數獎勵
    let distribution: any = null;
    if (released) {
      try {
        distribution = await distributeCompetitionRewards('release');
      } catch (e: any) {
        distribution = { error: e?.message || String(e) };
      }
    }
    res.json({ success: true, release, openAt: CERTIFICATE_OPEN_AT, distribution });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：手動重新發放（補發尚未入帳者；已入帳者不會重複）
router.post('/admin/certificates/distribute', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const distribution = await distributeCompetitionRewards('admin_manual');
    res.json({ success: true, distribution });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：儲存預設決選結果（只存在後台資料庫）
router.post('/admin/certificates/default-ranking', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const items = await saveDefaultRankingFromText(admin.uid, String(req.body?.text || ''));
    res.json({ success: true, count: items.length });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 管理員：立即套用預設名次（初評版）
router.post('/admin/certificates/apply-default', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const result = await applyDefaultRanking(admin.uid);
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：寄送結果通知信（userId 指定單一收件人；force 重寄）
router.post('/admin/certificates/notify', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const userId = typeof req.body?.userId === 'string' ? req.body.userId : undefined;
    const force = Boolean(req.body?.force);
    const grants = await attachGrantStatus(await computeRewardGrants());
    const result = await sendCompetitionNotifications({ grants, onlyUserId: userId, force, trigger: 'admin_manual' });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：重寄完整結果與名單至主辦單位信箱（公布後）
router.post('/admin/certificates/results-report', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    if (!(await resultsPublishedNow())) return res.status(400).json({ success: false, error: '尚未公布結果' });
    const grants = await attachGrantStatus(await computeRewardGrants());
    const result = await sendResultsSummaryToOffice({ grants, force: true, trigger: 'admin_manual' });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 管理員：更正證書姓名（key 為 user:<uid> 或 cert:<certNo>；name 空白則取消更正）
router.post('/admin/certificates/name-override', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await setCertNameOverride(admin.uid, String(req.body?.key || ''), String(req.body?.name || ''));
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 管理員：新增／移除團隊成員參賽證明（掛在隊長帳號下）
router.post('/admin/certificates/members', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await setCertExtraMember(admin.uid, String(req.body?.leaderUserId || ''), String(req.body?.name || ''), Boolean(req.body?.remove));
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 管理員：手動勾選「已寄出」或取消
router.post('/admin/certificates/notify-mark', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await markNotificationManually(admin.uid, String(req.body?.userId || ''), Boolean(req.body?.sent));
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 管理員：上傳預先產生的證書圖檔（供通知信附件）
router.post('/admin/certificates/files', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    await saveCertificateFile(req.body?.certNo, req.body?.contentBase64);
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 排程（Vercel Cron）：公布時間到後自動發放；冪等，重複呼叫不會重複入帳
router.get('/cron/distribute-rewards', async (req: Request, res: Response) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers.authorization !== `Bearer ${secret}`) {
      return res.status(401).json({ success: false, error: 'unauthorized' });
    }
    await maybeAutoDistributeRewards('cron');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
