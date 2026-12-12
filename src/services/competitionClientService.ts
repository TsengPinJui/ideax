/**
 * 創星季 (IdeaX 創星季) - 前端客戶端服務層
 * 
 * 遵守安全邊界：
 * 1. 凡涉及點數變更、提案提交、分享獎勵、管理員審核均攜帶 Firebase Auth ID Token，
 *    由後端執行可信身分查核與原子性交易；
 * 2. 未登入或未能安全驗證之身分，關閉操作按鈕並提示登入，不以 localStorage / 前端 state 充當憑證；
 * 3. 檔案上傳驗證大小、MIME 型態與路徑。
 */

import { auth, storage } from './firebase';
import type { CertificateData } from '../utils/competitionCertificate';
import { compressBase64Image } from '../utils/imageUploadUtils';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import {
  StarSeasonProposal,
  CompetitionAccount,
  StarSeasonStage,
  StarSeasonTrack,
  COMPETITION_POINTS_CONFIG,
  DEFAULT_COMPETITION_SCHEDULE,
  ParticipantRegistrationData,
  JudgeApplicationData,
  ProposalComment,
} from '../types/competition';
import { getSimulatedCommentsForProposalId } from '../data/virtualProposalsSeed';

async function getAuthHeader(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) {
    return {
      'Content-Type': 'application/json',
    };
  }
  try {
    const idToken = await user.getIdToken();
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    };
  } catch {
    return {
      'Content-Type': 'application/json',
    };
  }
}

/**
 * 取得公開競賽提案列表
 */
export async function fetchProposals(stage?: StarSeasonStage, track?: StarSeasonTrack): Promise<StarSeasonProposal[]> {
  try {
    const params = new URLSearchParams();
    if (stage) params.append('stage', stage);
    if (track) params.append('track', track);

    // 等登入狀態確定後帶上憑證，作者才看得到自己待審核的提案（最多等 3 秒）
    try {
      const ready = (auth as any).authStateReady?.();
      if (ready) await Promise.race([ready, new Promise((r) => setTimeout(r, 3000))]);
    } catch { /* ignore */ }
    const res = await fetch(`/api/competition/proposals?${params.toString()}`, { headers: await getAuthHeader() });
    if (!res.ok) throw new Error('無法載入提案列表');
    const data = await res.json();
    return data.proposals || [];
  } catch (err) {
    console.warn('[Competition] fetchProposals fallback:', err);
    return [];
  }
}

/**
 * 取得單一公開競賽提案詳細資料（支援直接連結與搜尋引擎直達）
 */
export async function fetchSingleProposal(proposalId: string): Promise<StarSeasonProposal | null> {
  if (!proposalId) return null;
  try {
    const res = await fetch(`/api/competition/proposals/${encodeURIComponent(proposalId)}`);
    if (!res.ok) {
      // 找不到時嘗試從全量列表匹配
      const all = await fetchProposals();
      return all.find((p) => p.id === proposalId) || null;
    }
    const data = await res.json();
    return data.proposal || null;
  } catch (err) {
    console.warn('[Competition] fetchSingleProposal fallback:', err);
    try {
      const all = await fetchProposals();
      return all.find((p) => p.id === proposalId) || null;
    } catch {
      return null;
    }
  }
}

/**
 * 記錄提案瀏覽次數（已依規定停止統計內容瀏覽次數）
 */
export async function recordProposalView(_proposalId: string): Promise<number | null> {
  // 不再統計內容瀏覽次數
  return null;
}

/**
 * 取得當前用戶之競賽點數錢包
 */
export async function fetchMyCompetitionAccount(): Promise<{ account: CompetitionAccount | null; error?: string }> {
  if (!auth.currentUser) {
    return { account: null, error: '請登入以查看創星季競賽點數' };
  }

  try {
    const headers = await getAuthHeader();
    const res = await fetch('/api/competition/account', { headers });
    const data = await res.json();
    if (!res.ok) {
      return { account: null, error: data.error || '無法取得競賽點數' };
    }
    return { account: data.account };
  } catch (err: any) {
    return { account: null, error: err.message };
  }
}

/**
 * 領取分享推薦碼 100 競賽點數
 */
export async function claimShareBonus(): Promise<{ success: boolean; message: string; account?: CompetitionAccount }> {
  if (!auth.currentUser) {
    return { success: false, message: '請登入後再領取分享推薦碼獎勵' };
  }

  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/claim-share-bonus', {
    method: 'POST',
    headers,
  });
  const data = await res.json();
  return data;
}

/**
 * 支持提案（模擬募資投點）
 */
export async function supportProposal(params: {
  proposalId: string;
  points: number;
}): Promise<{ success: boolean; message: string; newAvailablePoints?: number; newProposalPoints?: number }> {
  if (!auth.currentUser) {
    return { success: false, message: '未登入：請先登入後再進行支持投點' };
  }

  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/support', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...params,
      idempotencyKey: `sup-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    }),
  });

  const data = await res.json();
  return data;
}

/**
 * 提交競賽提案（含敏感聯絡人資料隔離）
 */
export async function submitProposal(params: {
  title: string;
  stage: StarSeasonStage;
  track: StarSeasonTrack;
  summary: string;
  description: string;
  userId?: string;
  userName?: string;
  userAvatar?: string;
  userRole?: string;
  sourcePainPointProposalId?: string;
  sourcePainPointTitle?: string;
  attachmentUrl?: string;
  attachmentName?: string;
  attachmentSize?: number;
  attachmentMime?: string;
  images?: string[];
  externalLink?: string;
  technicalFeasibility?: string;
  marketAnalysis?: string;
  businessModelFinancials?: string;
  tags?: string[];
  aiCategorized?: boolean;
  referredByAmbassadorCode?: string;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  schoolOrOrg?: string;
  bankCode?: string;
  bankAccount?: string;
  idNumber?: string;
}): Promise<{ success: boolean; proposalId?: string; message: string }> {
  const effectiveUserId = auth.currentUser?.uid || params.userId;
  if (!effectiveUserId || effectiveUserId === 'user-guest') {
    return { success: false, message: '請先登入帳號再提交競賽提案' };
  }

  // 圖片會先壓縮到整份提案不超過資料庫單筆上限（約 1MB），伺服器再嘗試轉存到雲端儲存空間
  const body = await shrinkInlineImages(JSON.stringify({ ...params, userId: effectiveUserId }), MAX_PROPOSAL_PAYLOAD_CHARS);
  if (body.length > MAX_PROPOSAL_PAYLOAD_CHARS) {
    return { success: false, message: '提案內容（含圖片）太大，無法送出。請減少段落中的圖片數量後再試一次。' };
  }

  const headers = await getAuthHeader();
  let res: Response;
  try {
    res = await fetch('/api/competition/proposals', { method: 'POST', headers, body });
  } catch {
    return { success: false, message: '網路連線失敗，提案尚未送出，請確認網路後再試一次。' };
  }
  const data = await readJsonSafely(res);
  if (!res.ok || !data?.success) {
    return {
      success: false,
      message: data?.message || data?.error || describeHttpFailure(res.status),
    };
  }
  return data;
}

/** 提案資料上限：Firestore 單筆文件 1MB，留安全空間 */
const MAX_PROPOSAL_PAYLOAD_CHARS = 900 * 1024;
const INLINE_IMAGE_RE = /data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+/g;

/** 依序以更小的尺寸與畫質重新壓縮內嵌圖片，直到整份資料小於上限 */
async function shrinkInlineImages(json: string, limit: number): Promise<string> {
  if (json.length <= limit) return json;
  const passes: Array<[number, number]> = [[1024, 0.72], [800, 0.62], [640, 0.55], [480, 0.5]];
  let current = json;
  for (const [maxSide, quality] of passes) {
    const found = Array.from(new Set(current.match(INLINE_IMAGE_RE) || []));
    if (found.length === 0) break;
    const map = new Map<string, string>();
    for (const d of found) map.set(d, await compressBase64Image(d, maxSide, maxSide, quality));
    current = current.replace(INLINE_IMAGE_RE, (m) => map.get(m) || m);
    if (current.length <= limit) break;
  }
  return current;
}

/** 伺服器若回傳非 JSON（例如錯誤頁），不要讓瀏覽器丟出看不懂的英文錯誤 */
async function readJsonSafely(res: Response): Promise<any> {
  const text = await res.text().catch(() => '');
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function describeHttpFailure(status: number): string {
  if (status === 413) return '提案內容太大，無法送出。請減少圖片數量後再試一次。';
  if (status === 401 || status === 403) return '登入狀態已過期，請重新登入後再送出提案。';
  if (status >= 500) return `伺服器暫時無法處理（錯誤碼 ${status}），提案尚未送出，請稍後再試。`;
  return `提案送出失敗（錯誤碼 ${status}），請稍後再試。`;
}

/**
 * 上傳提案附件至 Firebase Storage (具備檔案大小與 MIME 檢驗)
 */
export async function uploadProposalAttachment(file: File): Promise<{
  url: string;
  name: string;
  size: number;
  mime: string;
}> {
  if (!auth.currentUser) {
    throw new Error('請登入後再上傳附件檔案');
  }

  // 大小限制：不得超過 20MB
  const MAX_SIZE = 20 * 1024 * 1024;
  if (file.size > MAX_SIZE) {
    throw new Error('檔案大小超過 20MB 限制');
  }

  // MIME 驗證：僅允許 PDF, ZIP, 簡報, Word, 文件與常見影像
  const allowedTypes = [
    'application/pdf',
    'application/zip',
    'application/x-zip-compressed',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'image/png',
    'image/jpeg',
  ];

  if (!allowedTypes.includes(file.type) && !file.name.endsWith('.zip') && !file.name.endsWith('.pdf')) {
    throw new Error('不支援的檔案格式，請上傳 PDF、ZIP 或 Word/PPT 格式檔案');
  }

  const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `competition_attachments/${auth.currentUser.uid}/${Date.now()}_${sanitizedFileName}`;
  const storageRef = ref(storage, path);

  const snapshot = await uploadBytes(storageRef, file, {
    contentType: file.type,
    customMetadata: {
      uploadedBy: auth.currentUser.uid,
      originalName: file.name,
    },
  });

  const url = await getDownloadURL(snapshot.ref);

  return {
    url,
    name: file.name,
    size: file.size,
    mime: file.type || 'application/octet-stream',
  };
}

/**
 * 管理員審核提案
 */
export async function adminReviewProposal(params: {
  proposalId: string;
  status: 'approved' | 'rejected';
  reviewNote?: string;
}): Promise<{ success: boolean; message: string }> {
  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/admin/review-proposal', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return await res.json();
}

/**
 * 管理員審核參賽者報名
 */
export async function adminReviewRegistration(params: {
  registrationId: string;
  status: 'approved' | 'rejected';
  reviewNote?: string;
}): Promise<{ success: boolean; message: string }> {
  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/admin/review-registration', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return await res.json();
}

/**
 * 管理員審核專家資格
 */
export async function adminReviewExpert(params: {
  expertId: string;
  status: 'approved' | 'rejected';
  isJudgeSelected?: boolean;
  reviewNote?: string;
}): Promise<{ success: boolean; message: string }> {
  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/admin/review-expert', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return await res.json();
}

/**
 * 管理員核定最終名次與痛點採用獎勵
 */
export async function adminConfirmAward(params: {
  proposalId: string;
  finalRank: number;
  awardConfirmed: boolean;
  adoptedSourceApproved?: boolean;
}): Promise<{ success: boolean; message: string }> {
  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/admin/confirm-award', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return await res.json();
}

/**
 * 愛心按讚 / 取消按讚提案（社群互動，更新收藏名單）
 */
export async function toggleLikeProposal(
  proposalId: string,
  currentLikesCount?: number
): Promise<{
  success: boolean;
  liked: boolean;
  likeCount: number;
  likedProposalIds: string[];
}> {
  if (!auth.currentUser) {
    throw new Error('請先登入後再進行愛心按讚收藏');
  }

  const headers = await getAuthHeader();
  const res = await fetch(`/api/competition/proposals/${proposalId}/like`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ currentLikesCount }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || '按讚失敗');
  }
  return data;
}

export const likeProposal = toggleLikeProposal;

/**
 * 取得當前用戶收藏/按讚的提案 ID 清單
 */
export async function fetchUserLikedProposalIds(): Promise<string[]> {
  if (!auth.currentUser) return [];

  try {
    const headers = await getAuthHeader();
    const res = await fetch('/api/competition/my-likes', { headers });
    if (!res.ok) return [];
    const data = await res.json();
    return data.likedProposalIds || [];
  } catch {
    return [];
  }
}

/**
 * 取得提案討論留言列表（創星季僅顯示真實留言，不混入模擬假留言）
 */
export async function fetchProposalComments(proposalId: string): Promise<ProposalComment[]> {
  try {
    const res = await fetch(`/api/competition/proposals/${proposalId}/comments`);
    if (!res.ok) return [];
    const data = await res.json();
    const serverComments: ProposalComment[] = data.comments || [];
    return serverComments.filter(
      (c) =>
        !(c as any).isSimulated &&
        !String(c.id || '').startsWith('sim-') &&
        !String(c.id || '').startsWith('ans-vp-') &&
        !String((c as any).userId || c.authorId || '').startsWith('u-vp-') &&
        !String((c as any).userId || c.authorId || '').startsWith('u-agent-')
    );
  } catch {
    return [];
  }
}

/**
 * 發表提案交流討論留言
 */
export async function postProposalComment(
  proposalId: string,
  content: string
): Promise<{ success: boolean; comment?: ProposalComment; error?: string }> {
  if (!auth.currentUser) {
    return { success: false, error: '請先登入後再發表討論留言' };
  }

  const headers = await getAuthHeader();
  const res = await fetch(`/api/competition/proposals/${proposalId}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content }),
  });
  return await res.json();
}

/**
 * 參賽者報名（依大專校院青年創新創業募資模擬學習平台體驗規格）
 */
export async function registerParticipant(
  data: ParticipantRegistrationData & { userId?: string }
): Promise<{ success: boolean; proposalId?: string; message: string }> {
  const effectiveUserId = auth.currentUser?.uid || data.userId;
  if (!effectiveUserId || effectiveUserId === 'user-guest') {
    return { success: false, message: '請先登入帳號再提交參賽報名' };
  }

  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/register-participant', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...data, userId: effectiveUserId }),
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    return {
      success: false,
      message: json.message || json.error || '報名失敗，請確認欄位是否填寫完整',
    };
  }
  return {
    ...json,
    message: json.message || '報名參賽成功！您已完成創星季參賽者登錄。',
  };
}

/**
 * 成為專家 / 申請專家（同步錄入認證專家名單並具備 300 萬點額度）
 */
export async function applyJudge(
  data: JudgeApplicationData & { userId?: string }
): Promise<{ success: boolean; message: string; solverId?: string }> {
  const effectiveUserId = auth.currentUser?.uid || data.userId;
  if (!effectiveUserId || effectiveUserId === 'user-guest') {
    return { success: false, message: '請先登入帳號再申請成為專家' };
  }

  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/apply-judge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...data, userId: effectiveUserId }),
  });
  const json = await res.json();
  return {
    ...json,
    message: json.message || json.error || (json.success ? '申請成功' : '申請失敗'),
  };
}

/**
 * 取得推廣大使個人資訊、自己的推薦碼與推薦名單 (含 NT$800 試算)
 */
export async function fetchMyAmbassadorData(): Promise<{
  success: boolean;
  referralCode?: string;
  totalReferred?: number;
  approvedCount?: number;
  commissionPending?: number;
  referrals?: Array<{
    id: string;
    proposalId: string;
    proposalTitle: string;
    authorName: string;
    status: string;
    rewardAmount: number;
    createdAt: string;
  }>;
  error?: string;
}> {
  if (!auth.currentUser) {
    return { success: false, error: '請先登入帳號' };
  }

  try {
    const headers = await getAuthHeader();
    const res = await fetch('/api/competition/ambassador/me', { headers });
    return await res.json();
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * 綁定輸入之推廣大使推薦碼
 */
export async function bindAmbassadorReferralCode(
  referralCode: string
): Promise<{ success: boolean; message: string }> {
  if (!auth.currentUser) {
    return { success: false, message: '請先登入帳號再綁定推薦碼' };
  }

  const headers = await getAuthHeader();
  const res = await fetch('/api/competition/ambassador/bind', {
    method: 'POST',
    headers,
    body: JSON.stringify({ referralCode }),
  });
  return await res.json();
}

// =============================================================================
// 參賽證明與獲獎證書
// =============================================================================

async function authedJson(url: string, init?: RequestInit): Promise<any> {
  try {
    const ready = (auth as any).authStateReady?.();
    if (ready) await Promise.race([ready, new Promise((r) => setTimeout(r, 5000))]);
  } catch { /* ignore */ }
  const res = await fetch(url, { ...(init || {}), headers: { ...(await getAuthHeader()), ...((init && init.headers) || {}) } });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`伺服器回應異常（HTTP ${res.status}）`);
  }
  if (!res.ok || data?.success === false) throw new Error(data?.error || data?.message || `請求失敗（HTTP ${res.status}）`);
  return data;
}

/** 參賽者：取得自己的參賽證明與獎狀（管理員確認名次並開放後才有） */
export async function fetchMyCertificates(): Promise<{ released: boolean; releasedAt?: string; openAt?: string; certificates: CertificateData[] }> {
  const data = await authedJson('/api/competition/certificates/me');
  return { released: Boolean(data.released), releasedAt: data.releasedAt, openAt: data.openAt, certificates: data.certificates || [] };
}

/** 管理員：取得全站證明與開放狀態 */
export async function fetchAdminCertificates(): Promise<{
  release: { released: boolean; releasedAt?: string; releasedBy?: string };
  openAt?: string;
  certificates: CertificateData[];
  rewards: AdminRewardGrant[];
  notifications: AdminNotifyItem[];
  mailerConfigured: boolean;
  defaultRanking: AdminDefaultRankItem[];
  rankingPreview: boolean;
}> {
  const data = await authedJson('/api/competition/admin/certificates');
  return {
    release: data.release || { released: false },
    openAt: data.openAt,
    certificates: data.certificates || [],
    rewards: data.rewards || [],
    notifications: data.notifications || [],
    mailerConfigured: Boolean(data.mailerConfigured),
    defaultRanking: data.defaultRanking || [],
    rankingPreview: Boolean(data.rankingPreview),
  };
}

/** 管理員：確認名次並開放下載／撤回 */
export interface AdminRewardGrant {
  grantId: string;
  userId: string;
  recipientName: string;
  kindLabel: string;
  rewardKind: string;
  points: number;
  expiresDays: number;
  detail?: string;
  status?: 'granted' | 'pending' | 'no_user' | 'failed';
  grantedAt?: string;
  error?: string;
}

export interface RewardDistributionResult {
  granted?: number;
  already?: number;
  noUser?: number;
  failed?: number;
  skipped?: string;
  error?: string;
}

export async function setCertificatesReleased(released: boolean): Promise<{ release: { released: boolean; releasedAt?: string }; distribution?: RewardDistributionResult | null }> {
  const data = await authedJson('/api/competition/admin/certificates/release', {
    method: 'POST',
    body: JSON.stringify({ released }),
  });
  return { release: data.release, distribution: data.distribution };
}

/** 管理員：補發尚未入帳的獎勵點數（已入帳者不會重複） */
export async function distributeRewardsNow(): Promise<RewardDistributionResult> {
  const data = await authedJson('/api/competition/admin/certificates/distribute', { method: 'POST' });
  return data.distribution || {};
}

export interface AdminNotifyItem {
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

/** 管理員：寄送結果通知信（不指定 userId 則寄給所有未寄者） */
export async function sendResultNotifications(opts: { userId?: string; force?: boolean } = {}): Promise<any> {
  const data = await authedJson('/api/competition/admin/certificates/notify', { method: 'POST', body: JSON.stringify(opts) });
  return data.result || {};
}

/** 管理員：上傳證書圖檔（JPEG base64）供通知信附件 */
export async function uploadCertificateFile(certNo: string, contentBase64: string): Promise<void> {
  await authedJson('/api/competition/admin/certificates/files', { method: 'POST', body: JSON.stringify({ certNo, contentBase64 }) });
}

export interface AdminDefaultRankItem {
  rank: number;
  label: string;
  author: string;
  scores: { innovation: number; completeness: number; feasibility: number; business: number; total: number };
  proposalId?: string;
  proposalTitle?: string;
  sourcePainPointTitle?: string;
}

/** 管理員：立即套用預設名次（初評版） */
export async function applyDefaultRankingNow(): Promise<{ applied: number; missing: string[] }> {
  const data = await authedJson('/api/competition/admin/certificates/apply-default', { method: 'POST' });
  return data.result || { applied: 0, missing: [] };
}

/** 管理員：儲存預設決選結果（每行 名次|標題關鍵字|作者|創新|完整|可行|商業） */
export async function saveDefaultRankingText(text: string): Promise<number> {
  const data = await authedJson('/api/competition/admin/certificates/default-ranking', { method: 'POST', body: JSON.stringify({ text }) });
  return data.count || 0;
}

/** 管理員：手動勾選已寄出／取消 */
export async function markNotificationSent(userId: string, sent: boolean): Promise<void> {
  await authedJson('/api/competition/admin/certificates/notify-mark', { method: 'POST', body: JSON.stringify({ userId, sent }) });
}

/** 管理員：設定提案企劃書（附件）是否僅限主辦單位與提案者本人查閱 */
export async function setProposalAttachmentsPrivate(proposalId: string, isPrivate: boolean): Promise<boolean> {
  const data = await authedJson(`/api/competition/admin/proposals/${encodeURIComponent(proposalId)}/attachments-private`, {
    method: 'POST',
    body: JSON.stringify({ private: isPrivate }),
  });
  return Boolean(data.attachmentsPrivate);
}

/** 管理員：更正證書姓名（key：user:<uid> 套用本人全部證明；cert:<certNo> 只套用單一證明；name 空白取消） */
export async function setCertificateName(key: string, name: string): Promise<void> {
  await authedJson('/api/competition/admin/certificates/name-override', { method: 'POST', body: JSON.stringify({ key, name }) });
}

/** 管理員：新增／移除團隊成員參賽證明 */
export async function setCertificateMember(leaderUserId: string, name: string, remove = false): Promise<void> {
  await authedJson('/api/competition/admin/certificates/members', { method: 'POST', body: JSON.stringify({ leaderUserId, name, remove }) });
}
