import React, { useEffect, useMemo, useState } from 'react';
import { Award, Download, FileText, Loader2, Lock, RefreshCw, Unlock } from 'lucide-react';
import { fetchAdminCertificates, setCertificatesReleased, distributeRewardsNow, type AdminRewardGrant, type RewardDistributionResult } from '../../services/competitionClientService';
import { downloadCertificate, type CertificateData } from '../../utils/competitionCertificate';

// 管理員：自動產生參賽證明、獎狀與獎勵清單；確認名次後開放參賽者自行下載
export default function AdminCertificatesPanel({ onToast }: { onToast?: (msg: string) => void }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [certs, setCerts] = useState<CertificateData[]>([]);
  const [rewards, setRewards] = useState<AdminRewardGrant[]>([]);
  const [distributing, setDistributing] = useState(false);
  const [release, setRelease] = useState<{ released: boolean; releasedAt?: string }>({ released: false });
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [openAt, setOpenAt] = useState<string>('2026-12-16T00:00:00+08:00');
  const openReached = Date.now() >= new Date(openAt).getTime();

  const load = () => {
    setLoading(true);
    setError('');
    fetchAdminCertificates()
      .then((r) => {
        setCerts(r.certificates);
        setRewards(r.rewards);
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
            : '✅ 已確認名次，將於 12/16 00:00 公布結果時自動開放下載並發放點數'
          : '🔒 已撤回下載，參賽者暫時無法下載'
      );
      load();
    } catch (e: any) {
      onToast?.(`❌ ${e?.message || '設定失敗'}`);
    } finally {
      setSaving(false);
    }
  };

  // 證書日期：公布結果日（12/16）或之後的確認日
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

  return (
    <div className="space-y-4">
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
                : '名次已確認：將於 12/16 00:00 公布結果時自動開放下載'
              : '尚未確認名次：參賽者目前無法下載'}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={load}
              className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-stone-700 font-bold flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" /> 重新產生
            </button>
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
            決選名次須先在「決選名次與痛點採用獎勵」設定名次並勾選官方確認，才會列入獎狀與獎勵清單。
          </li>
          <li>按下「確認名次並開放下載」後，要到 12/16 00:00 公布結果時才同步開放下載（創星季個人選單「參賽證明與獎狀」），並自動發放點數獎勵；沒有參賽資格或未獲獎者無法下載。</li>
          <li>點數依競賽辦法自動計算、每筆只入帳一次；現金獎金與實體好禮仍需人工發放。</li>
          {!hasTop3 && <li className="font-bold">目前尚無已確認的前三名，開放前請先完成名次確認。</li>}
        </ul>
      </div>

      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="搜尋姓名、團隊、作品或證書編號"
        className="w-full px-3 py-2 rounded-xl border border-stone-200 text-sm"
      />

      {loading ? (
        <div className="py-10 flex items-center justify-center gap-2 text-sm text-stone-500">
          <Loader2 className="w-4 h-4 animate-spin" /> 產生中…
        </div>
      ) : error ? (
        <p className="text-sm text-rose-600">{error}</p>
      ) : (
        <>
          <RewardsTable
            rewards={rewards}
            canDistribute={release.released && openReached}
            distributing={distributing}
            onDistribute={runDistribute}
          />
          <Section
            title={`獎勵清單（決選與痛點採用，${majorAwards.length}）`}
            list={majorAwards.filter(match)}
            busy={busy}
            onDownload={dl}
            onDownloadAll={() => downloadAll(majorAwards.filter(match))}
            empty="尚無已確認的決選名次。"
          />
          <Section
            title={`痛點提出獎（${painSubmit.length}）`}
            list={painSubmit.filter(match)}
            busy={busy}
            onDownload={dl}
            onDownloadAll={() => downloadAll(painSubmit.filter(match))}
            empty="尚無審核通過的痛點。"
          />
          <Section
            title={`參賽證明（${participation.length}）`}
            list={participation.filter(match)}
            busy={busy}
            onDownload={dl}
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
  empty,
}: {
  title: string;
  list: CertificateData[];
  busy: string | null;
  onDownload: (c: CertificateData) => void;
  onDownloadAll?: () => void;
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
                  {c.teamName ? <span className="font-bold text-stone-500">（{c.teamName}）</span> : null}
                </p>
                {c.proposalTitle && <p className="text-stone-600">作品／痛點：{c.proposalTitle}</p>}
                {c.relatedProposalTitle && <p className="text-stone-600">採用解方：{c.relatedProposalTitle}</p>}
                {c.entries && c.entries.length > 0 && <p className="text-stone-600">{c.entries.join('；')}</p>}
                {c.rewardText && <p className="text-amber-800 font-bold">獎勵：{c.rewardText}</p>}
                <p className="text-stone-400 font-mono">{c.certNo}</p>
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
