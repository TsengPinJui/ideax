import React, { useEffect, useMemo, useState } from 'react';
import { Award, Download, FileText, Loader2, Lock, RefreshCw, Unlock } from 'lucide-react';
import { fetchAdminCertificates, setCertificatesReleased, distributeRewardsNow, sendResultNotifications, uploadCertificateFile, applyDefaultRankingNow, markNotificationSent, setCertificateName, setCertificateMember, saveDefaultRankingText, type AdminDefaultRankItem, type AdminRewardGrant, type AdminNotifyItem, type RewardDistributionResult } from '../../services/competitionClientService';
import { downloadCertificate, renderCertificateJpegBase64, type CertificateData } from '../../utils/competitionCertificate';

// 管理員：自動產生參賽證明、獎狀與獎勵清單；確認名次後開放參賽者自行下載
export default function AdminCertificatesPanel({ onToast }: { onToast?: (msg: string) => void }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [certs, setCerts] = useState<CertificateData[]>([]);
  const [rewards, setRewards] = useState<AdminRewardGrant[]>([]);
  const [distributing, setDistributing] = useState(false);
  const [notifications, setNotifications] = useState<AdminNotifyItem[]>([]);
  const [mailerConfigured, setMailerConfigured] = useState(false);
  const [genProgress, setGenProgress] = useState<string>('');
  const [mailBusy, setMailBusy] = useState<string | null>(null);
  const [defaultRanking, setDefaultRanking] = useState<AdminDefaultRankItem[]>([]);
  const [applyingDefault, setApplyingDefault] = useState(false);
  const [rankingPreview, setRankingPreview] = useState(false);
  const [release, setRelease] = useState<{ released: boolean; releasedAt?: string }>({ released: false });
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [openAt, setOpenAt] = useState<string>('2026-12-12T00:00:00+08:00');
  const openReached = Date.now() >= new Date(openAt).getTime();

  const load = () => {
    setLoading(true);
    setError('');
    fetchAdminCertificates()
      .then((r) => {
        setCerts(r.certificates);
        setRewards(r.rewards);
        setNotifications(r.notifications);
        setMailerConfigured(r.mailerConfigured);
        setDefaultRanking(r.defaultRanking);
        setRankingPreview(r.rankingPreview);
        setRelease(r.release);
        if (r.openAt) setOpenAt(r.openAt);
      })
      .catch((e) => setError(e?.message || '載入失敗'))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  useEffect(() => {
    if (!confirmArmed) return;
    const t = setTimeout(() => setConfirmArmed(false), 5000);
    return () => clearTimeout(t);
  }, [confirmArmed]);

  const toggleRelease = async () => {
    const next = !release.released;
    if (next && !confirmArmed) {
      setConfirmArmed(true);
      return;
    }
    setConfirmArmed(false);
    setSaving(true);
    try {
      const r = await setCertificatesReleased(next);
      setRelease(r.release);
      onToast?.(
        next
          ? openReached
            ? `✅ 已公布並開放下載${describeDistribution(r.distribution)}`
            : '✅ 已確認名次，將於 12/12 公布期間開始時自動公布'
          : '🔒 已撤回下載，參賽者暫時無法下載'
      );
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '設定失敗'}`);
    } finally {
      setSaving(false);
    }
  };

  // 證書日期：公布期間開始日（12/12）或之後的確認日
  // 預先產生所有證書圖檔並上傳，公布時通知信會自動附上
  const generateFiles = async () => {
    const list = certs;
    let ok = 0;
    for (let i = 0; i < list.length; i++) {
      setGenProgress(`產生中 ${i + 1}/${list.length}…`);
      try {
        const b64 = await renderCertificateJpegBase64(list[i], issuedAt);
        await uploadCertificateFile(list[i].certNo, b64);
        ok++;
      } catch (e: any) {
        onToast?.(`❌ ${list[i].recipientName}：${e?.message || '圖檔產生失敗'}`);
      }
    }
    setGenProgress('');
    onToast?.(`✅ 已產生 ${ok}/${list.length} 份證書圖檔，公布時會附在通知信中`);
    load();
  };

  const sendMail = async (userId?: string, force?: boolean) => {
    setMailBusy(userId || 'all');
    try {
      // 分批寄送：伺服器每次寄到時間上限就回報剩餘數，這裡自動接續直到寄完
      const r: any = { sent: 0, already: 0, noEmail: 0, notConfigured: 0, failed: 0, remaining: 0 };
      for (let round = 0; round < 20; round++) {
        const x = await sendResultNotifications({ userId, force });
        if (x.skipped) {
          r.skipped = x.skipped;
          break;
        }
        r.sent += x.sent || 0;
        r.noEmail = x.noEmail || 0;
        r.notConfigured = x.notConfigured || 0;
        r.failed = x.failed || 0;
        r.already = x.already || 0;
        r.remaining = x.remaining || 0;
        if (!r.remaining) break;
        onToast?.(`✉️ 已寄出 ${r.sent} 封，剩 ${r.remaining} 封繼續寄送中…`);
      }
      if (r.skipped) onToast?.(`ℹ️ ${r.skipped}`);
      else
        onToast?.(
          `✉️ 已寄出 ${r.sent || 0} 封${r.already ? `、先前已寄 ${r.already}` : ''}${r.noEmail ? `、無信箱 ${r.noEmail}` : ''}${
            r.notConfigured ? `、寄信服務未設定 ${r.notConfigured}` : ''
          }${r.failed ? `、失敗 ${r.failed}` : ''}${r.remaining ? `、尚餘 ${r.remaining} 封請再按一次` : ''}`
        );
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '寄送失敗'}`);
    } finally {
      setMailBusy(null);
    }
  };

  const applyDefault = async () => {
    if (!window.confirm('確定要立即套用預設名次？前十名會寫入決選名次並標記官方確認。')) return;
    setApplyingDefault(true);
    try {
      const r = await applyDefaultRankingNow();
      onToast?.(`✅ 已套用預設名次 ${r.applied} 件${r.missing.length ? `；找不到：${r.missing.join('、')}` : ''}`);
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '套用失敗'}`);
    } finally {
      setApplyingDefault(false);
    }
  };

  const renameCert = async (c: CertificateData) => {
    const key = c.individual ? `cert:${c.certNo}` : `user:${c.userId}`;
    const name = window.prompt(
      c.individual ? '更正此團隊成員的姓名（留空則取消更正）：' : '更正此人的姓名（會套用到他的所有證明與獎狀；留空則取消更正）：',
      c.recipientName
    );
    if (name === null) return;
    try {
      await setCertificateName(key, name);
      onToast?.('✅ 姓名已更正，證明與獎狀會以新姓名產生；如已寄出通知，可重新產生圖檔後重寄');
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '更正失敗'}`);
    }
  };
  const [memberLeader, setMemberLeader] = useState('');
  const [memberName, setMemberName] = useState('');
  const addMember = async () => {
    if (!memberLeader || !memberName.trim()) return;
    try {
      await setCertificateMember(memberLeader, memberName.trim());
      onToast?.(`✅ 已新增 ${memberName.trim()} 的參賽證明（由隊長帳號下載）`);
      setMemberName('');
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '新增失敗'}`);
    }
  };
  const removeMember = async (c: CertificateData) => {
    if (!c.memberOf || !window.confirm(`移除 ${c.recipientName} 的參賽證明？（報名名單內的成員無法移除）`)) return;
    try {
      await setCertificateMember(c.memberOf, c.recipientName, true);
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '移除失敗'}`);
    }
  };

  const runDistribute = async () => {
    setDistributing(true);
    try {
      const d = await distributeRewardsNow();
      onToast?.(d.skipped ? `ℹ️ ${d.skipped}` : `✅ 發放完成${describeDistribution(d)}`);
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '發放失敗'}`);
    } finally {
      setDistributing(false);
    }
  };

  const issuedAt = (() => {
    const o = new Date(openAt).getTime();
    const r = release.released && release.releasedAt ? new Date(release.releasedAt).getTime() : 0;
    return new Date(Math.max(o, r)).toISOString();
  })();
  const dl = async (c: CertificateData) => {
    setBusy(c.certNo);
    try {
      await downloadCertificate(c, issuedAt);
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '下載失敗'}`);
    } finally {
      setBusy(null);
    }
  };

  const q = query.trim().toLowerCase();
  const match = (c: CertificateData) =>
    !q ||
    [c.recipientName, c.teamName, c.proposalTitle, c.title, c.certNo, ...(c.entries || [])]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));

  const order: Record<string, number> = {
    champion: 1,
    runner_up: 2,
    third: 3,
    pain_point_adoption_top3: 4,
    pain_point_adoption_top10: 5,
    pain_point_submit: 6,
  };
  const awards = useMemo(
    () => certs.filter((c) => c.kind === 'award').sort((a, b) => (order[a.awardKey || ''] || 9) - (order[b.awardKey || ''] || 9) || (a.finalRank || 99) - (b.finalRank || 99)),
    [certs]
  );
  const majorAwards = awards.filter((c) => c.awardKey !== 'pain_point_submit');
  const painSubmit = awards.filter((c) => c.awardKey === 'pain_point_submit');
  const participation = certs.filter((c) => c.kind === 'participation');
  const hasTop3 = majorAwards.some((c) => c.finalRank && c.finalRank <= 3 && !c.awardKey?.startsWith('pain'));

  const downloadAll = async (list: CertificateData[]) => {
    for (const c of list) {
      await dl(c);
      await new Promise((r) => setTimeout(r, 700));
    }
  };

  const Step = ({ n, title, desc }: { n: string; title: string; desc: string }) => (
    <div className="flex items-start gap-2 pt-2">
      <span className="w-6 h-6 rounded-full bg-stone-900 text-white text-xs font-black flex items-center justify-center shrink-0">{n}</span>
      <div>
        <p className="text-sm font-black text-stone-900">{title}</p>
        <p className="text-[11px] text-stone-500">{desc}</p>
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <p className="text-xs text-stone-500">依步驟完成：確認名次 → 開放公布 → 準備通知信 → 點數發放 → 檢查證明。</p>
        <button
          type="button"
          onClick={load}
          className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-stone-700 text-xs font-bold flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" /> 重新整理
        </button>
      </div>

      {loading ? (
        <div className="py-10 flex items-center justify-center gap-2 text-sm text-stone-500">
          <Loader2 className="w-4 h-4 animate-spin" /> 產生中…
        </div>
      ) : error ? (
        <p className="text-sm text-rose-600">{error}</p>
      ) : (
        <>
          {rankingPreview && (
            <p className="px-3 py-2 rounded-xl bg-sky-50 border border-sky-200 text-sky-900 text-xs font-bold">
              目前尚未確認名次：下方的獎狀、點數獎勵與痛點採用好禮為依「預設決選結果」試算的預覽，公布時才會正式生效。
            </p>
          )}

          <Step n="1" title="決選名次" desc="貼上或套用預設結果；也可到「④ 決選名次確認」自行調整。" />
          <DefaultRankingSection items={defaultRanking} applying={applyingDefault} released={release.released} onApply={applyDefault} onSaved={load} onToast={onToast} />

          <Step n="2" title="確認並開放公布" desc="公布期間 12/12～12/16：確認後立即公布，同步開放下載、發放點數並寄出通知信。" />
      {/* 開放狀態 */}
      <div
        className={`p-4 rounded-2xl border text-xs space-y-2 ${
          release.released ? 'bg-emerald-50 border-emerald-300 text-emerald-950' : 'bg-amber-50 border-amber-300 text-amber-950'
        }`}
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-black text-sm">
            {release.released ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
            {release.released
              ? openReached
                ? '已開放參賽者下載'
                : '名次已確認：將於 12/12 公布期間開始時自動公布'
              : '尚未確認名次：參賽者目前無法下載'}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleRelease}
              disabled={saving || loading}
              className={`px-3 py-1.5 rounded-xl font-black text-white cursor-pointer disabled:opacity-60 ${
                release.released
                  ? 'bg-stone-700 hover:bg-stone-600'
                  : confirmArmed
                    ? 'bg-amber-500 ring-2 ring-amber-300'
                    : 'bg-emerald-600 hover:bg-emerald-500'
              }`}
            >
              {saving ? '處理中…' : release.released ? '撤回下載' : confirmArmed ? '名次確認無誤？再按一次開放' : '確認名次並開放下載'}
            </button>
          </div>
        </div>
        <ul className="list-disc pl-4 space-y-0.5 text-[11px] leading-relaxed opacity-90">
          <li>證明與獎狀依真實資料自動產生；管理員隨時可預覽、下載任何人的證明。</li>
          <li>
            決選名次須先在「④ 決選名次確認」設定並勾選官方確認，或套用上方預設結果，才會列入獎狀與獎勵清單。
          </li>
          <li>公布期間（12/12～12/16）按下「確認名次並開放下載」即立即公布：開放下載（創星季個人選單「參賽證明與獎狀」）、自動發放點數並寄送通知信；沒有參賽資格或未獲獎者無法下載。</li>
          <li>12/16 00:00 前仍未確認時，系統自動套用預設結果並公布。</li>
          <li>點數依競賽辦法自動計算、每筆只入帳一次；現金獎金與實體好禮仍需人工發放。</li>
          {!hasTop3 && <li className="font-bold">目前尚無已確認的前三名，開放前請先完成名次確認。</li>}
        </ul>
      </div>


          <Step n="3" title="結果通知信" desc="公布前先產生證書圖檔（信件附件）；公布後可一次寄出、查看狀態或手動勾選。" />
          <NotifySection
            items={notifications}
            mailerConfigured={mailerConfigured}
            canSend={release.released && openReached}
            genProgress={genProgress}
            mailBusy={mailBusy}
            onGenerate={generateFiles}
            onSend={sendMail}
            onToast={onToast}
            onMarked={load}
          />

          <Step n="4" title="點數獎勵發放" desc="公布時自動入帳，每筆只發一次；現金與好禮需人工處理。" />
          <RewardsTable
            rewards={rewards}
            canDistribute={release.released && openReached}
            distributing={distributing}
            onDistribute={runDistribute}
          />

          <Step n="5" title="證明與獎狀檢查" desc="預覽、下載任何人的證明，確認名稱與內容正確。" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜尋姓名、團隊、作品或證書編號"
            className="w-full px-3 py-2 rounded-xl border border-stone-200 text-sm"
          />
          <Section
            title={`獎狀：決選與痛點採用（${majorAwards.length}）`}
            list={majorAwards.filter(match)}
            busy={busy}
            onDownload={dl}
            onDownloadAll={() => downloadAll(majorAwards.filter(match))}
            onRename={renameCert}
            empty="尚無已確認的決選名次。"
          />
          <Section
            title={`獎狀：痛點提出獎（${painSubmit.length}）`}
            list={painSubmit.filter(match)}
            busy={busy}
            onDownload={dl}
            onDownloadAll={() => downloadAll(painSubmit.filter(match))}
            onRename={renameCert}
            empty="尚無審核通過的痛點。"
          />
          <div className="p-3 rounded-2xl border border-stone-200 bg-stone-50 space-y-2">
            <p className="text-xs font-black text-stone-800">新增團隊成員參賽證明</p>
            <p className="text-[11px] text-stone-500">報名名單內的成員會自動核發；名單外的成員可在此加入。成員證明掛在隊長帳號下，由隊長下載，通知信也會附給隊長。</p>
            <div className="flex gap-2 flex-wrap">
              <select value={memberLeader} onChange={(e) => setMemberLeader(e.target.value)} className="px-2 py-1.5 rounded-xl border border-stone-200 text-xs bg-white min-w-[10rem]">
                <option value="">選擇隊長／參賽者</option>
                {participation
                  .filter((c) => !c.individual)
                  .map((c) => (
                    <option key={c.userId} value={c.userId}>
                      {c.teamName ? `${c.teamName}（${c.recipientName}）` : c.recipientName}
                    </option>
                  ))}
              </select>
              <input value={memberName} onChange={(e) => setMemberName(e.target.value)} placeholder="成員姓名" className="px-2 py-1.5 rounded-xl border border-stone-200 text-xs flex-1 min-w-[6rem]" />
              <button type="button" onClick={addMember} disabled={!memberLeader || !memberName.trim()} className="px-3 py-1.5 rounded-xl bg-stone-900 text-white text-xs font-black cursor-pointer disabled:opacity-50">
                新增
              </button>
            </div>
          </div>
          <Section
            title={`參賽證明（${participation.length}）`}
            list={participation.filter(match)}
            busy={busy}
            onDownload={dl}
            onRename={renameCert}
            onRemove={removeMember}
            empty="尚無具參賽資格者。"
          />
        </>
      )}
    </div>
  );
}

function Section({
  title,
  list,
  busy,
  onDownload,
  onDownloadAll,
  onRename,
  onRemove,
  empty,
}: {
  title: string;
  list: CertificateData[];
  busy: string | null;
  onDownload: (c: CertificateData) => void;
  onDownloadAll?: () => void;
  onRename?: (c: CertificateData) => void;
  onRemove?: (c: CertificateData) => void;
  empty: string;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-black text-stone-900">{title}</h3>
        {onDownloadAll && list.length > 1 && (
          <button type="button" onClick={onDownloadAll} className="text-xs font-bold text-amber-700 hover:underline cursor-pointer">
            全部下載
          </button>
        )}
      </div>
      {list.length === 0 ? (
        <p className="text-xs text-stone-500">{empty}</p>
      ) : (
        <div className="space-y-1.5">
          {list.map((c) => (
            <div key={c.certNo} className="flex items-start gap-3 p-3 rounded-2xl border border-stone-200 bg-white">
              <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                {c.kind === 'award' ? <Award className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
              </div>
              <div className="min-w-0 flex-1 text-xs space-y-0.5">
                <p className="font-black text-stone-900">
                  {c.title}・{c.recipientName}
                  {c.individual ? <span className="font-bold text-sky-700">（團隊成員）</span> : null}
                  {c.teamName ? <span className="font-bold text-stone-500">（{c.teamName}）</span> : null}
                </p>
                {c.proposalTitle && <p className="text-stone-600">作品／痛點：{c.proposalTitle}</p>}
                {c.relatedProposalTitle && <p className="text-stone-600">採用解方：{c.relatedProposalTitle}</p>}
                {c.entries && c.entries.length > 0 && <p className="text-stone-600">{c.entries.join('；')}</p>}
                {c.rewardText && <p className="text-amber-800 font-bold">獎勵：{c.rewardText}</p>}
                <p className="text-stone-400 font-mono">{c.certNo}</p>
              </div>
              <div className="flex flex-col gap-1 shrink-0">
              {onRename && (
                <button type="button" onClick={() => onRename(c)} className="px-2.5 py-1 rounded-xl border border-stone-200 text-stone-700 text-[11px] font-bold cursor-pointer">
                  更正姓名
                </button>
              )}
              {onRemove && c.memberOf && (
                <button type="button" onClick={() => onRemove(c)} className="px-2.5 py-1 rounded-xl border border-rose-200 text-rose-700 text-[11px] font-bold cursor-pointer">
                  移除
                </button>
              )}
              </div>
              <button
                type="button"
                onClick={() => onDownload(c)}
                disabled={busy === c.certNo}
                className="px-2.5 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-black flex items-center gap-1 cursor-pointer disabled:opacity-60 shrink-0"
              >
                {busy === c.certNo ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                下載
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function describeDistribution(d?: RewardDistributionResult | null): string {
  if (!d) return '';
  if (d.error) return `；點數發放失敗：${d.error}`;
  if (d.skipped) return '';
  const parts = [`點數已發放 ${d.granted || 0} 筆`];
  if (d.already) parts.push(`先前已入帳 ${d.already} 筆`);
  if (d.noUser) parts.push(`找不到會員 ${d.noUser} 筆`);
  if (d.failed) parts.push(`失敗 ${d.failed} 筆`);
  return `；${parts.join('、')}`;
}

function RewardsTable({
  rewards,
  canDistribute,
  distributing,
  onDistribute,
}: {
  rewards: AdminRewardGrant[];
  canDistribute: boolean;
  distributing: boolean;
  onDistribute: () => void;
}) {
  const total = rewards.reduce((s, r) => s + r.points, 0);
  const grantedTotal = rewards.filter((r) => r.status === 'granted').reduce((s, r) => s + r.points, 0);
  const statusText: Record<string, string> = { granted: '已入帳', pending: '待發放', no_user: '找不到會員', failed: '發放失敗' };
  const statusCls: Record<string, string> = {
    granted: 'bg-emerald-100 text-emerald-800',
    pending: 'bg-stone-100 text-stone-600',
    no_user: 'bg-rose-100 text-rose-700',
    failed: 'bg-rose-100 text-rose-700',
  };
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-black text-stone-900">
          點數獎勵發放（{rewards.length} 筆，共 {total.toLocaleString()} 點；已入帳 {grantedTotal.toLocaleString()} 點）
        </h3>
        {canDistribute && (
          <button
            type="button"
            onClick={onDistribute}
            disabled={distributing}
            className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-white text-xs font-black cursor-pointer disabled:opacity-60"
          >
            {distributing ? '發放中…' : '補發未入帳點數'}
          </button>
        )}
      </div>
      {rewards.length === 0 ? (
        <p className="text-xs text-stone-500">目前沒有應發放的點數獎勵。</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-stone-200 bg-white">
          <table className="w-full text-xs">
            <thead className="bg-stone-50 text-stone-500">
              <tr>
                <th className="text-left px-3 py-2 font-bold">得獎者</th>
                <th className="text-left px-3 py-2 font-bold">獎項</th>
                <th className="text-right px-3 py-2 font-bold">點數</th>
                <th className="text-left px-3 py-2 font-bold">狀態</th>
              </tr>
            </thead>
            <tbody>
              {rewards.map((r) => (
                <tr key={r.grantId} className="border-t border-stone-100 align-top">
                  <td className="px-3 py-2 font-bold text-stone-900">{r.recipientName}</td>
                  <td className="px-3 py-2 text-stone-700">
                    {r.kindLabel}
                    {r.detail && <span className="block text-stone-400">{r.detail}</span>}
                  </td>
                  <td className="px-3 py-2 text-right font-black text-stone-900 whitespace-nowrap">
                    {r.points.toLocaleString()}
                    <span className="block text-[10px] font-normal text-stone-400">效期 {r.expiresDays} 日</span>
                  </td>
                  <td className="px-3 py-2">
                    <span className={`px-2 py-0.5 rounded-full font-bold whitespace-nowrap ${statusCls[r.status || 'pending']}`}>
                      {statusText[r.status || 'pending']}
                    </span>
                    {r.error && <span className="block text-rose-600 mt-0.5">{r.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function NotifySection({
  items,
  mailerConfigured,
  canSend,
  genProgress,
  mailBusy,
  onGenerate,
  onSend,
  onToast,
  onMarked,
}: {
  items: AdminNotifyItem[];
  mailerConfigured: boolean;
  canSend: boolean;
  genProgress: string;
  mailBusy: string | null;
  onGenerate: () => void;
  onSend: (userId?: string, force?: boolean) => void;
  onToast?: (m: string) => void;
  onMarked: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [marking, setMarking] = useState<string | null>(null);
  const toggleMark = async (it: AdminNotifyItem) => {
    const next = it.status !== 'sent';
    setMarking(it.userId);
    try {
      await markNotificationSent(it.userId, next);
      onToast?.(next ? `✅ 已標記 ${it.name} 為已寄出` : `↩️ 已取消 ${it.name} 的已寄出標記`);
      onMarked();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '標記失敗'}`);
    } finally {
      setMarking(null);
    }
  };
  const fmt = (iso?: string) => {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '';
    }
  };
  const statusText: Record<string, string> = {
    sent: '已寄出',
    pending: '待寄送',
    no_email: '找不到信箱',
    not_configured: '寄信服務未設定',
    failed: '寄送失敗',
  };
  const statusCls: Record<string, string> = {
    sent: 'bg-emerald-100 text-emerald-800',
    pending: 'bg-stone-100 text-stone-600',
    no_email: 'bg-rose-100 text-rose-700',
    not_configured: 'bg-amber-100 text-amber-800',
    failed: 'bg-rose-100 text-rose-700',
  };
  const copy = async (t: string) => {
    try {
      await navigator.clipboard.writeText(t);
      onToast?.('📋 已複製');
    } catch {
      onToast?.('❌ 複製失敗，請手動選取文字');
    }
  };
  const sentCount = items.filter((i) => i.status === 'sent').length;
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-black text-stone-900">
          結果通知信（{items.length} 位，已寄出 {sentCount}）
        </h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onGenerate}
            disabled={!!genProgress}
            className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-stone-700 text-xs font-bold cursor-pointer disabled:opacity-60"
            title="產生每份證書的圖檔，公布時附在通知信中"
          >
            {genProgress || '產生證書圖檔（信件附件）'}
          </button>
          {canSend && (
            <button
              type="button"
              onClick={() => onSend()}
              disabled={mailBusy !== null}
              className="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-black cursor-pointer disabled:opacity-60"
            >
              {mailBusy === 'all' ? '寄送中…' : '一次寄出全部未寄通知'}
            </button>
          )}
        </div>
      </div>
      <p className="text-[11px] text-stone-500 leading-relaxed">
        公布時（12/12～12/16 確認名次後）會自動寄出通知信；若已產生證書圖檔，信中會附上該收件人的參賽證明與獎狀。手動寄出者可勾選左側方框確認，系統就不會再自動寄送。
        {!mailerConfigured && ' 目前尚未設定寄信服務（RESEND_API_KEY），請展開各收件人，用可複製文案或寄送連結手動寄出。'}
      </p>
      {items.length === 0 ? (
        <p className="text-xs text-stone-500">目前沒有收件人。</p>
      ) : (
        <div className="space-y-1.5">
          {items.map((it) => (
            <div key={it.userId} className="rounded-2xl border border-stone-200 bg-white">
              <div className="flex items-center gap-2 p-3 text-xs">
                <label className="flex items-center shrink-0 cursor-pointer" title="手動確認已寄出（勾選後不會再自動寄送）">
                  <input
                    type="checkbox"
                    checked={it.status === 'sent'}
                    disabled={marking === it.userId}
                    onChange={() => toggleMark(it)}
                    className="w-4 h-4 accent-emerald-600 cursor-pointer"
                  />
                </label>
                <div className="min-w-0 flex-1">
                  <p className="font-black text-stone-900 truncate">
                    {it.name}
                    <span className="font-normal text-stone-500">　{it.email || '（無信箱）'}</span>
                  </p>
                  <p className="text-stone-500 truncate">
                    {it.certificates.map((c) => c.title).join('、')}
                    {it.points > 0 ? `｜${it.points.toLocaleString()} 點` : ''}｜附件 {it.attachmentsReady}/{it.certificates.length}
                  </p>
                  {it.error && <p className="text-rose-600 truncate">{it.error}</p>}
                </div>
                <div className="text-right shrink-0">
                  <span className={`px-2 py-0.5 rounded-full font-bold whitespace-nowrap ${statusCls[it.status] || statusCls.pending}`}>
                    {it.status === 'sent' && it.manual ? '已寄出（手動）' : statusText[it.status] || it.status}
                  </span>
                  {it.status === 'sent' && it.sentAt && <span className="block text-[10px] text-stone-400 mt-0.5">{fmt(it.sentAt)}</span>}
                </div>
                <button
                  type="button"
                  onClick={() => setOpen(open === it.userId ? null : it.userId)}
                  className="px-2 py-1 rounded-lg border border-stone-200 text-stone-700 font-bold cursor-pointer whitespace-nowrap"
                >
                  {open === it.userId ? '收合' : '文案'}
                </button>
              </div>
              {open === it.userId && (
                <div className="border-t border-stone-100 p-3 space-y-2 text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    <button type="button" onClick={() => copy(it.subject)} className="px-2 py-1 rounded-lg bg-stone-100 font-bold cursor-pointer">
                      複製主旨
                    </button>
                    <button type="button" onClick={() => copy(it.text)} className="px-2 py-1 rounded-lg bg-stone-100 font-bold cursor-pointer">
                      複製內文
                    </button>
                    {it.email && (
                      <button type="button" onClick={() => copy(it.email!)} className="px-2 py-1 rounded-lg bg-stone-100 font-bold cursor-pointer">
                        複製信箱
                      </button>
                    )}
                    {it.mailto && (
                      <a href={it.mailto} className="px-2 py-1 rounded-lg bg-amber-500 text-white font-black">
                        寄送連結
                      </a>
                    )}
                    {canSend && mailerConfigured && it.email && (
                      <button
                        type="button"
                        onClick={() => onSend(it.userId, it.status === 'sent')}
                        disabled={mailBusy !== null}
                        className="px-2 py-1 rounded-lg bg-stone-900 text-white font-black cursor-pointer disabled:opacity-60"
                      >
                        {mailBusy === it.userId ? '寄送中…' : it.status === 'sent' ? '重寄' : '寄送'}
                      </button>
                    )}
                  </div>
                  <p className="font-bold text-stone-800">{it.subject}</p>
                  <pre className="whitespace-pre-wrap font-sans text-stone-700 bg-stone-50 rounded-xl p-3 max-h-64 overflow-y-auto">{it.text}</pre>
                  <p className="text-[11px] text-stone-400">手動寄送時，可在上方各證明的「下載」取得圖檔作為附件。</p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function DefaultRankingSection({
  items,
  applying,
  released,
  onApply,
  onSaved,
  onToast,
}: {
  items: AdminDefaultRankItem[];
  applying: boolean;
  released: boolean;
  onApply: () => void;
  onSaved: () => void;
  onToast?: (m: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      const n = await saveDefaultRankingText(text);
      onToast?.(`✅ 已儲存預設結果 ${n} 筆`);
      setEditing(false);
      setText('');
      onSaved();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '儲存失敗'}`);
    } finally {
      setSaving(false);
    }
  };
  const editor = (
    <div className="space-y-2">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={8}
        placeholder={'每行一筆：名次|提案標題關鍵字|作者|創新|完整|可行|商業\n例：1|某提案|作者名|32|16|18|18'}
        className="w-full px-3 py-2 rounded-xl border border-stone-200 text-xs font-mono"
      />
      <div className="flex gap-2">
        <button type="button" onClick={save} disabled={saving || !text.trim()} className="px-3 py-1.5 rounded-xl bg-stone-900 text-white text-xs font-black cursor-pointer disabled:opacity-60">
          {saving ? '儲存中…' : '儲存預設結果'}
        </button>
        {items.length > 0 && (
          <button type="button" onClick={() => setEditing(false)} className="px-3 py-1.5 rounded-xl border border-stone-200 text-xs font-bold cursor-pointer">
            取消
          </button>
        )}
      </div>
    </div>
  );
  if (items.length === 0 || editing) {
    return (
      <section className="space-y-2">
        <h3 className="text-sm font-black text-stone-900">預設決選結果（只存在後台，分數僅管理員可見）</h3>
        <p className="text-[11px] text-stone-500">貼上預設名次後，若 12/16 00:00 前仍未確認名次，系統會自動套用並公布。</p>
        {editor}
      </section>
    );
  }
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-black text-stone-900">預設決選結果（初評版，分數僅管理員可見）</h3>
        {!released && (
          <button type="button" onClick={() => setEditing(true)} className="px-3 py-1.5 rounded-xl border border-stone-200 bg-white text-stone-600 text-xs font-bold cursor-pointer">
            重新貼上
          </button>
        )}
        {!released && (
          <button
            type="button"
            onClick={onApply}
            disabled={applying}
            className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-stone-700 text-xs font-bold cursor-pointer disabled:opacity-60"
          >
            {applying ? '套用中…' : '立即套用預設名次'}
          </button>
        )}
      </div>
      <p className="text-[11px] text-stone-500 leading-relaxed">
        12/16 00:00 前若尚未確認任何決選名次、也沒有按過「撤回下載」，系統會自動套用以下名次並公布結果（同步開放下載、發放點數與寄送通知）。
        若要改名次，請在「決選名次與痛點採用獎勵」設定並確認，系統就會改用你的版本。
      </p>
      <div className="overflow-x-auto rounded-2xl border border-stone-200 bg-white">
        <table className="w-full text-xs">
          <thead className="bg-stone-50 text-stone-500">
            <tr>
              <th className="text-left px-3 py-2 font-bold">名次</th>
              <th className="text-left px-3 py-2 font-bold">提案</th>
              <th className="text-right px-3 py-2 font-bold whitespace-nowrap">創新／完整／可行／商業</th>
              <th className="text-right px-3 py-2 font-bold">總分</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.rank} className="border-t border-stone-100 align-top">
                <td className="px-3 py-2 font-black text-stone-900 whitespace-nowrap">第 {it.rank} 名</td>
                <td className="px-3 py-2 text-stone-800">
                  <span className="font-bold">{it.label}</span>
                  <span className="text-stone-500">（{it.author}）</span>
                  {!it.proposalId && <span className="block text-rose-600 font-bold">找不到對應提案，套用時會略過</span>}
                  {it.sourcePainPointTitle && <span className="block text-stone-400">採用痛點：{it.sourcePainPointTitle}</span>}
                </td>
                <td className="px-3 py-2 text-right text-stone-600 whitespace-nowrap">
                  {it.scores.innovation}／{it.scores.completeness}／{it.scores.feasibility}／{it.scores.business}
                </td>
                <td className="px-3 py-2 text-right font-black text-stone-900">{it.scores.total}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
