import React, { useEffect, useState } from 'react';
import { Award, Download, FileText, Loader2, X } from 'lucide-react';
import { fetchMyCertificates } from '../../services/competitionClientService';
import { downloadCertificate, type CertificateData } from '../../utils/competitionCertificate';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

// 參賽者自行下載參賽證明與獎狀：資格由伺服器判定，管理員確認名次並開放後才可下載
export default function MyCertificatesModal({ isOpen, onClose }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [released, setReleased] = useState(false);
  const [releasedAt, setReleasedAt] = useState<string | undefined>();
  const [certs, setCerts] = useState<CertificateData[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    setLoading(true);
    setError('');
    fetchMyCertificates()
      .then((r) => {
        if (!alive) return;
        setReleased(r.released);
        setReleasedAt(r.releasedAt);
        setCerts(r.certificates);
      })
      .catch((e) => alive && setError(e?.message || '載入失敗'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleDownload = async (c: CertificateData) => {
    setBusy(c.certNo);
    try {
      await downloadCertificate(c, releasedAt);
    } catch (e: any) {
      setError(e?.message || '下載失敗');
    } finally {
      setBusy(null);
    }
  };

  const awards = certs.filter((c) => c.kind === 'award');
  const participation = certs.filter((c) => c.kind === 'participation');

  return (
    <div className="fixed inset-0 z-[300] bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-3xl bg-white shadow-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="我的參賽證明與獎狀"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-black text-stone-900 flex items-center gap-2">
            <Award className="w-5 h-5 text-amber-600" />
            我的參賽證明與獎狀
          </h2>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-stone-100 cursor-pointer" aria-label="關閉">
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading ? (
          <div className="py-10 flex items-center justify-center gap-2 text-sm text-stone-500">
            <Loader2 className="w-4 h-4 animate-spin" /> 載入中…
          </div>
        ) : error ? (
          <p className="text-sm text-rose-600">{error}</p>
        ) : !released ? (
          <p className="text-sm text-stone-600 leading-relaxed">
            參賽證明與獎狀將於主辦單位公布競賽結果（12/12～12/16）時同步開放下載，屆時請再回來查看。
          </p>
        ) : certs.length === 0 ? (
          <p className="text-sm text-stone-600 leading-relaxed">
            這個帳號目前沒有可下載的證明。參賽證明需完成報名審核或有審核通過的提案、痛點；獎狀僅提供給獲獎者。
          </p>
        ) : (
          <div className="space-y-4">
            {awards.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-black text-amber-800">獎狀</h3>
                {awards.map((c) => (
                  <CertRow key={c.certNo} c={c} busy={busy === c.certNo} onDownload={() => handleDownload(c)} />
                ))}
              </section>
            )}
            {participation.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-black text-stone-700">參賽證明</h3>
                {participation.map((c) => (
                  <CertRow key={c.certNo} c={c} busy={busy === c.certNo} onDownload={() => handleDownload(c)} />
                ))}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CertRow({ c, busy, onDownload }: { c: CertificateData; busy: boolean; onDownload: () => void }) {
  return (
    <div className="flex items-center gap-3 p-3 rounded-2xl border border-stone-200 bg-stone-50/60">
      <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
        {c.kind === 'award' ? <Award className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-black text-stone-900 truncate">{c.title}</p>
        <p className="text-[11px] text-stone-500 truncate">
          {c.proposalTitle || (c.entries || []).join('；') || c.recipientName}
        </p>
        {c.rewardText && <p className="text-[11px] text-amber-800 mt-0.5">{c.rewardText}</p>}
      </div>
      <button
        type="button"
        onClick={onDownload}
        disabled={busy}
        className="px-3 py-1.5 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs font-black flex items-center gap-1 cursor-pointer disabled:opacity-60 shrink-0"
      >
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
        下載
      </button>
    </div>
  );
}
